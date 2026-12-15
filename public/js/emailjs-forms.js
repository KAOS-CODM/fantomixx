document.addEventListener("DOMContentLoaded", () => {
  const forms = [...document.querySelectorAll("[data-emailjs-form]")];
  if (!forms.length) return;

  let settingsPromise;
  let initialized = false;

  const getSettings = () => {
    if (!settingsPromise) {
      settingsPromise = fetch("/api/public-config", { cache: "no-store" }).then(async response => {
        if (!response.ok) throw new Error("Email settings could not be loaded.");
        const config = await response.json();
        const settings = config.emailjs;
        if (!settings?.serviceId || !settings.templateId || !settings.publicKey) {
          throw new Error("Email forms are not configured yet.");
        }
        return settings;
      });
    }
    return settingsPromise;
  };

  const buildTemplateParams = (form, fields) => {
    if (form.dataset.emailjsForm === "recommendation") {
      const creator = fields.get("creator");
      return {
        form_type: "Comic recommendation",
        from_name: fields.get("name"),
        reply_to: fields.get("email"),
        subject: `Comic recommendation: ${fields.get("comicTitle")}`,
        message: [
          `Comic: ${fields.get("comicTitle")}`,
          creator ? `Creator: ${creator}` : "",
          "",
          fields.get("reason")
        ].filter(Boolean).join("\n")
      };
    }

    return {
      form_type: "Contact",
      from_name: fields.get("name"),
      reply_to: fields.get("email"),
      subject: fields.get("subject"),
      message: fields.get("message")
    };
  };

  forms.forEach(form => {
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (form.dataset.pending === "true" || !form.reportValidity()) return;

      const message = form.querySelector('[role="status"]');
      const button = form.querySelector('button[type="submit"]');
      const honeypot = form.elements.namedItem("website");
      if (!message || !button) return;

      message.textContent = "";
      message.removeAttribute("data-kind");
      if (honeypot?.value) {
        message.textContent = "This submission could not be accepted.";
        message.dataset.kind = "error";
        return;
      }

      const originalLabel = button.textContent;
      form.dataset.pending = "true";
      form.setAttribute("aria-busy", "true");
      button.disabled = true;
      button.textContent = "Sending…";

      try {
        const settings = await getSettings();
        if (!window.emailjs) throw new Error("Email service is unavailable.");
        if (!initialized) {
          window.emailjs.init({
            publicKey: settings.publicKey,
            limitRate: { id: "fantomixx-public-forms", throttle: 10000 }
          });
          initialized = true;
        }

        const fields = new FormData(form);
        const values = new Map(
          [...fields.entries()].map(([key, value]) => [key, String(value).trim()])
        );
        await window.emailjs.send(
          settings.serviceId,
          settings.templateId,
          buildTemplateParams(form, values)
        );
        message.textContent = "Your message has been sent. Thanks for getting in touch.";
        message.dataset.kind = "success";
        form.reset();
      } catch (error) {
        console.error("EmailJS form delivery failed:", error?.status || error?.name || "unknown");
        message.textContent = "We couldn’t send your message. Please try again or use the email link above.";
        message.dataset.kind = "error";
      } finally {
        delete form.dataset.pending;
        form.removeAttribute("aria-busy");
        button.disabled = false;
        button.textContent = originalLabel;
      }
    });
  });
});
