document.addEventListener("DOMContentLoaded", () => {
  const page = document.body.dataset.authPage;
  const message = document.getElementById("auth-message");
  if (!page || !message) return;

  const showMessage = (text, kind = "") => {
    message.textContent = text;
    if (kind) message.dataset.kind = kind;
    else delete message.dataset.kind;
  };

  document.querySelectorAll("[data-password-toggle]").forEach(button => {
    button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.passwordToggle);
      if (!input) return;
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      button.textContent = reveal ? "Hide" : "Show";
      button.setAttribute("aria-label", `${reveal ? "Hide" : "Show"} password`);
    });
  });

  async function post(url, payload) {
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "The request could not be completed.");
    }
    return data;
  }

  function setPending(form, pending, label) {
    const button = form.querySelector('button[type="submit"]');
    if (!button) return;
    if (pending) {
      button.dataset.label = button.textContent;
      button.textContent = label;
    } else {
      button.textContent = button.dataset.label || button.textContent;
      delete button.dataset.label;
    }
    button.disabled = pending;
    form.setAttribute("aria-busy", String(pending));
  }

  if (page === "login") {
    const form = document.getElementById("login-form");
    if (!form) return;

    if (new URLSearchParams(location.search).get("registered") === "1") {
      showMessage("Your account is ready. Sign in to continue.", "success");
    }

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      showMessage("");
      setPending(form, true, "Signing in…");
      try {
        await post("/api/auth/login", {
          email: document.getElementById("login-email").value.trim(),
          password: document.getElementById("login-password").value,
          rememberMe: document.getElementById("remember-me").checked
        });

        const requested = new URLSearchParams(location.search).get("next");
        let destination = "/index";
        if (requested && requested.startsWith("/") && !requested.startsWith("//") && !requested.includes("\\")) {
          const url = new URL(requested, location.origin);
          if (url.origin === location.origin) destination = `${url.pathname}${url.search}${url.hash}`;
        }
        location.assign(destination);
      } catch (error) {
        showMessage(error.message, "error");
        setPending(form, false);
      }
    });
  }

  if (page === "signup") {
    const form = document.getElementById("signup-form");
    const password = document.getElementById("signup-password");
    const confirmation = document.getElementById("signup-confirm");
    if (!form || !password || !confirmation) return;

    const validateConfirmation = () => {
      confirmation.setCustomValidity(
        confirmation.value && confirmation.value !== password.value
          ? "Passwords do not match."
          : ""
      );
    };
    password.addEventListener("input", validateConfirmation);
    confirmation.addEventListener("input", validateConfirmation);

    form.addEventListener("submit", async event => {
      event.preventDefault();
      validateConfirmation();
      if (!form.reportValidity()) return;
      showMessage("");
      setPending(form, true, "Creating account…");
      try {
        const result = await post("/api/auth/register", {
          name: document.getElementById("signup-name").value.trim(),
          email: document.getElementById("signup-email").value.trim(),
          password: password.value,
          passwordConfirm: confirmation.value
        });

        if (result.verificationRequired) {
          setPending(form, false);
          form.reset();
          if (result.verificationEmailSent) {
            showMessage("Account created. Check your email to verify it before signing in.", "success");
          } else {
            showMessage("Account created, but the verification email could not be sent.", "error");
            const resend = document.createElement("button");
            resend.className = "auth-inline-action";
            resend.type = "button";
            resend.textContent = "Request another verification email";
            resend.addEventListener("click", async () => {
              resend.disabled = true;
              resend.textContent = "Requesting…";
              try {
                const request = await post("/api/auth/verification", {
                  email: result.user.email
                });
                showMessage(request.message, "success");
              } catch (error) {
                showMessage(error.message, "error");
              } finally {
                resend.disabled = false;
                resend.textContent = "Request another verification email";
              }
            });
            message.append(document.createTextNode(" "), resend);
          }
          return;
        }
        location.assign("/login?registered=1");
      } catch (error) {
        showMessage(error.message, "error");
        setPending(form, false);
      }
    });
  }

  if (page === "forgot-password") {
    const form = document.getElementById("reset-request-form");
    if (!form) return;
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      showMessage("");
      setPending(form, true, "Sending…");
      try {
        await window.FantomixxPasswordReset.request(
          document.getElementById("reset-email").value.trim()
        );
        showMessage("If an account exists with that email, password reset instructions will be sent.", "success");
        form.reset();
      } catch (error) {
        showMessage(error.message, "error");
      } finally {
        setPending(form, false);
      }
    });
  }

  if (page === "reset-password") {
    const form = document.getElementById("reset-password-form");
    const password = document.getElementById("new-password");
    const confirmation = document.getElementById("confirm-password");
    const params = new URLSearchParams(location.search);
    const token = params.get("token") || "";
    const collection = params.get("collection") || "";
    if (!form || !password || !confirmation) return;

    const validateConfirmation = () => {
      confirmation.setCustomValidity(
        confirmation.value && confirmation.value !== password.value
          ? "Passwords do not match."
          : ""
      );
    };
    password.addEventListener("input", validateConfirmation);
    confirmation.addEventListener("input", validateConfirmation);

    if (!token || !["users", "admins"].includes(collection)) {
      showMessage("This reset link is invalid or expired. Request a new one to continue.", "error");
      form.hidden = true;
      return;
    }

    form.addEventListener("submit", async event => {
      event.preventDefault();
      validateConfirmation();
      if (!form.reportValidity()) return;
      showMessage("");
      setPending(form, true, "Updating…");
      try {
        await window.FantomixxPasswordReset.confirm(
          collection,
          token,
          password.value,
          confirmation.value
        );
        form.hidden = true;
        showMessage("Your password has been updated. You can now log in with your new password.", "success");
        const login = document.createElement("a");
        login.className = "auth-inline-action";
        login.href = "/login";
        login.textContent = "Log in";
        message.append(document.createTextNode(" "), login);
        login.focus();
      } catch (error) {
        showMessage(error.message, "error");
        setPending(form, false);
      }
    });
  }
});
