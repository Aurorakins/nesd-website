/* NESD: sends the contact and employment forms (form.nesd-form) without leaving the page and shows
   the result above the Send button. The forms are handled by worker/index.js. Without JavaScript the
   forms still submit normally and the Worker answers with a simple thank-you page. */
(function () {
  var MAX_RESUME_BYTES = 5 * 1024 * 1024;

  function showStatus(form, ok, message) {
    var status = form.querySelector(".form-status");
    status.className = "form-status alert " + (ok ? "alert-success" : "alert-danger");
    status.textContent = message;
  }

  function resetTurnstile(form) {
    var widget = form.querySelector(".cf-turnstile");
    if (widget && window.turnstile) window.turnstile.reset(widget);
  }

  document.querySelectorAll("form.nesd-form").forEach(function (form) {
    form.addEventListener("submit", function (event) {
      event.preventDefault();

      var file = form.querySelector('input[type="file"]');
      if (file && file.files[0] && file.files[0].size > MAX_RESUME_BYTES) {
        showStatus(form, false, "Your resume is larger than 5 MB. Please attach a smaller file.");
        return;
      }

      var button = form.querySelector('button[type="submit"]');
      var buttonHtml = button.innerHTML;
      button.disabled = true;
      button.textContent = "Sending...";

      fetch(form.action, {
        method: "POST",
        body: new FormData(form),
        headers: { Accept: "application/json" },
      })
        .then(function (res) {
          return res.json().catch(function () {
            return { ok: false, message: "Sorry, something went wrong. Please call us at (860) 328-0585." };
          });
        })
        .then(function (result) {
          if (result.ok) {
            form.querySelector(".form-fields").innerHTML =
              '<div class="form-status alert alert-success" role="status"></div>';
            showStatus(form, true, result.message);
          } else {
            showStatus(form, false, result.message);
            resetTurnstile(form);
          }
        })
        .catch(function () {
          showStatus(form, false, "We couldn't reach the server. Please check your connection, or call us at (860) 328-0585.");
          resetTurnstile(form);
        })
        .finally(function () {
          button.disabled = false;
          button.innerHTML = buttonHtml;
        });
    });
  });
})();
