// NESD website Worker.
//
// Cloudflare serves the Hugo site (./public) as static files. This script only runs for /api/*
// (see run_worker_first in wrangler.jsonc) and handles the two website forms:
//
//   POST /api/contact     -> emails the contact form to CONTACT_TO
//   POST /api/employment  -> emails the courier application (with optional resume) to EMPLOYMENT_TO
//
// Email is sent through Cloudflare Email Service (the EMAIL send_email binding in wrangler.jsonc).
// Settings, set in wrangler.jsonc ("vars") or as secrets in the Cloudflare dashboard
// (Workers & Pages > nesd-website > Settings > Variables and Secrets):
//   EMAIL                 binding - send_email binding; its allowed_destination_addresses must include
//                                   CONTACT_TO and EMPLOYMENT_TO, and each must be a verified destination
//   TURNSTILE_SECRET_KEY  secret  - Cloudflare Turnstile secret key (spam check; skipped if not set)
//   CONTACT_TO            var     - where contact form messages go (several: separate with commas)
//   EMPLOYMENT_TO         var     - where courier applications go (several: separate with commas)
//   MAIL_FROM             var     - sender address, on the domain onboarded in Email Service > Email Sending
//   DRY_RUN               var     - "true" logs emails instead of sending them (testing only)

const MAX_REQUEST_BYTES = 8 * 1024 * 1024; // whole submission
const MAX_RESUME_BYTES = 5 * 1024 * 1024; // resume file
const RESUME_TYPES = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

// Each form's fields, in the order they appear in the email.
// type: text | email | choice (value must be one of `options`) | multi (checkboxes) | file
const FORMS = {
  contact: {
    toVar: "CONTACT_TO",
    subject: (f) => `Website inquiry from ${f.name}${f.company ? ` (${f.company})` : ""}`,
    fields: [
      { name: "name", label: "Name", required: true, max: 200 },
      { name: "email", label: "Email", type: "email", required: true, max: 200 },
      { name: "phone", label: "Phone", max: 50 },
      { name: "company", label: "Company / organization", max: 200 },
      {
        name: "service",
        label: "Service",
        type: "choice",
        options: [
          "Lab specimen transport",
          "Time-critical medical delivery",
          "Dry ice - large quantity",
          "Dry ice - small quantity",
          "Other",
        ],
      },
      { name: "contact_method", label: "Preferred contact method", type: "choice", options: ["Email", "Phone"] },
      { name: "message", label: "Message", required: true, max: 5000, long: true },
    ],
  },
  employment: {
    toVar: "EMPLOYMENT_TO",
    subject: (f) => `Courier application from ${f.name}${f.town ? ` (${f.town})` : ""}`,
    fields: [
      { name: "name", label: "Name", required: true, max: 200 },
      { name: "email", label: "Email", type: "email", required: true, max: 200 },
      { name: "phone", label: "Phone", required: true, max: 50 },
      { name: "town", label: "Town / city", required: true, max: 200 },
      { name: "license", label: "Valid driver's license", type: "choice", required: true, options: ["Yes", "No"] },
      { name: "clean_record", label: "Clean driving record", type: "choice", required: true, options: ["Yes", "No"] },
      {
        name: "schedule",
        label: "Looking for",
        type: "choice",
        required: true,
        options: ["Full-time", "Part-time", "Either"],
      },
      { name: "shifts", label: "Available", type: "multi", options: ["Weekdays", "Nights", "Weekends"] },
      { name: "resume", label: "Resume", type: "file" },
      { name: "notes", label: "Anything else", max: 3000, long: true },
    ],
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/(contact|employment)\/?$/);

    if (!match) {
      if (url.pathname.startsWith("/api/")) return reply(request, 404, "Not found.");
      return env.ASSETS.fetch(request);
    }
    if (request.method !== "POST") {
      return reply(request, 405, "Please use the form on the website.");
    }

    try {
      return await handleForm(match[1], request, env);
    } catch (err) {
      console.error("Form error:", err && err.stack ? err.stack : err);
      return reply(request, 500, "Sorry, something went wrong sending your message. Please call us at (860) 328-0585.");
    }
  },
};

async function handleForm(formName, request, env) {
  const form = FORMS[formName];

  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_REQUEST_BYTES) {
    return reply(request, 413, "That submission is too large. Please keep your resume under 5 MB.");
  }

  let data;
  try {
    data = await request.formData();
  } catch {
    return reply(request, 400, "We couldn't read that submission. Please try again.");
  }

  // Honeypot: a hidden field people never see. Bots that fill it in get a fake "success".
  if (String(data.get("website") || "").trim() !== "") {
    return reply(request, 200, "Thank you!");
  }

  if (env.TURNSTILE_SECRET_KEY) {
    const passed = await verifyTurnstile(
      env.TURNSTILE_SECRET_KEY,
      data.get("cf-turnstile-response"),
      request.headers.get("CF-Connecting-IP"),
    );
    if (!passed) {
      return reply(request, 400, "The spam check didn't pass. Please refresh the page and try again.");
    }
  }

  // Read and validate every field.
  const values = {};
  const attachments = [];
  for (const field of form.fields) {
    const type = field.type || "text";

    if (type === "file") {
      const file = data.get(field.name);
      if (!file || typeof file === "string" || file.size === 0) {
        if (field.required) return reply(request, 400, `Please attach your ${field.label.toLowerCase()}.`);
        continue;
      }
      const ext = (file.name.split(".").pop() || "").toLowerCase();
      if (!RESUME_TYPES[ext]) {
        return reply(request, 400, "Please attach your resume as a PDF or Word document (.pdf, .doc, .docx).");
      }
      if (file.size > MAX_RESUME_BYTES) {
        return reply(request, 400, "Your resume is larger than 5 MB. Please attach a smaller file.");
      }
      const safeName = file.name.replace(/[^\w.\- ]+/g, "_").slice(-100);
      attachments.push({
        filename: safeName,
        content: await file.arrayBuffer(),
        type: RESUME_TYPES[ext],
        disposition: "attachment",
      });
      values[field.name] = safeName + " (attached)";
      continue;
    }

    if (type === "multi") {
      const picked = data.getAll(field.name).map(String).filter((v) => field.options.includes(v));
      if (field.required && picked.length === 0) return reply(request, 400, `Please choose: ${field.label}.`);
      values[field.name] = picked.join(", ");
      continue;
    }

    const value = String(data.get(field.name) || "").trim();
    if (!value) {
      if (field.required) return reply(request, 400, `Please fill in: ${field.label}.`);
      values[field.name] = "";
      continue;
    }
    if (field.max && value.length > field.max) {
      return reply(request, 400, `${field.label} is too long.`);
    }
    if (type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return reply(request, 400, "Please enter a valid email address.");
    }
    if (type === "choice" && !field.options.includes(value)) {
      return reply(request, 400, `Please choose a valid option for: ${field.label}.`);
    }
    values[field.name] = value;
  }

  // CONTACT_TO / EMPLOYMENT_TO can list several addresses separated by commas; each gets its own copy.
  const recipients = String(env[form.toVar] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const email = {
    from: parseAddress(env.MAIL_FROM),
    to: recipients,
    replyTo: values.email,
    subject: oneLine(form.subject(values)),
    text: emailText(form, values),
    html: emailHtml(form, values),
  };
  if (attachments.length) email.attachments = attachments;

  if (env.DRY_RUN === "true") {
    console.log("DRY_RUN email:", JSON.stringify({ ...email, attachments: attachments.map((a) => a.filename) }));
    return reply(request, 200, successMessage(formName));
  }
  if (!env.EMAIL || !env.MAIL_FROM || recipients.length === 0) {
    console.error("Form email is not configured: need the EMAIL send_email binding, MAIL_FROM and " + form.toVar);
    return reply(request, 500, "Sorry, our form isn't working right now. Please call us at (860) 328-0585.");
  }

  // A separate copy to each recipient, so one bad address (e.g. not yet verified) doesn't stop the others.
  // The visitor sees success if at least one copy was sent; failures are only logged.
  const results = await Promise.allSettled(recipients.map((to) => env.EMAIL.send({ ...email, to })));
  let sentCount = 0;
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      sentCount++;
    } else {
      // err.code is an Email Service code such as E_RECIPIENT_NOT_ALLOWED or E_SENDER_DOMAIN_NOT_AVAILABLE
      const err = result.reason;
      console.error("Email Service error sending to", recipients[i], err && err.code, err && err.message);
    }
  });

  if (sentCount === 0) {
    return reply(request, 502, "Sorry, your message didn't go through. Please try again or call us at (860) 328-0585.");
  }
  return reply(request, 200, successMessage(formName));
}

function successMessage(formName) {
  return formName === "employment"
    ? "Thank you for your interest in driving with NESD! We've received your information and will be in touch."
    : "Thank you! Your message has been sent, and we'll get back to you soon.";
}

async function verifyTurnstile(secret, token, ip) {
  if (!token) return false;
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", String(token));
  if (ip) body.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  const result = await res.json().catch(() => ({}));
  return result.success === true;
}

// The site's own script asks for JSON; a browser with JavaScript off gets a small HTML page instead.
function reply(request, status, message) {
  const ok = status >= 200 && status < 300;
  if ((request.headers.get("Accept") || "").includes("application/json")) {
    return new Response(JSON.stringify({ ok, message }), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>New England Same Day</title>
<style>body{font-family:sans-serif;max-width:560px;margin:80px auto;padding:0 16px;line-height:1.6;color:#333}a{color:#303f7e}</style>
</head><body><h1>${ok ? "Thank you" : "Something went wrong"}</h1><p>${escapeHtml(message)}</p>
<p><a href="/">Back to New England Same Day</a></p></body></html>`;
  return new Response(page, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function emailText(form, values) {
  return form.fields
    .filter((f) => values[f.name])
    .map((f) => (f.long ? `${f.label}:\n${values[f.name]}` : `${f.label}: ${values[f.name]}`))
    .join("\n\n");
}

function emailHtml(form, values) {
  const rows = form.fields
    .filter((f) => values[f.name])
    .map(
      (f) =>
        `<tr><th align="left" valign="top" style="padding:6px 16px 6px 0;white-space:nowrap">${escapeHtml(f.label)}</th>` +
        `<td style="padding:6px 0;white-space:pre-wrap">${escapeHtml(values[f.name])}</td></tr>`,
    )
    .join("");
  return `<div style="font-family:sans-serif;font-size:14px;color:#222"><table cellspacing="0">${rows}</table>` +
    `<p style="color:#888;font-size:12px">Sent from the form on newenglandsameday.com. Reply to this email to answer the sender.</p></div>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// "NESD Website <website@example.com>" -> { name, email }, the form Email Service expects for a display name.
function parseAddress(s) {
  const m = String(s || "").match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m && m[1] ? { name: m[1], email: m[2] } : String(s || "").trim();
}

function oneLine(s) {
  return String(s).replace(/[\r\n]+/g, " ").slice(0, 200);
}
