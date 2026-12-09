document.addEventListener("DOMContentLoaded", () => {
  const loginTab = document.getElementById("authLoginTab");
  const registerTab = document.getElementById("authRegisterTab");
  const loginForm = document.getElementById("authLoginForm");
  const registerForm = document.getElementById("authRegisterForm");
  const message = document.getElementById("authMessage");

  if (!loginTab || !registerTab || !loginForm || !registerForm) return;

  const selectTab = (tab) => {
    const loginActive = tab === "login";
    loginTab.setAttribute("aria-selected", String(loginActive));
    registerTab.setAttribute("aria-selected", String(!loginActive));
    loginForm.hidden = !loginActive;
    registerForm.hidden = loginActive;
    message.textContent = "";
  };

  loginTab.addEventListener("click", () => selectTab("login"));
  registerTab.addEventListener("click", () => selectTab("register"));

  loginForm.addEventListener("submit", async event => {
    event.preventDefault();
    message.textContent = "Signing in...";
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          email: document.getElementById("authLoginEmail").value,
          password: document.getElementById("authLoginPassword").value
        })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Sign-in failed");
      message.textContent = `Signed in as ${data.user.name || data.user.email}.`;
    } catch (error) {
      message.textContent = error.message;
    }
  });

  registerForm.addEventListener("submit", async event => {
    event.preventDefault();
    message.textContent = "Creating account...";
    try {
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          name: document.getElementById("authName").value,
          email: document.getElementById("authRegisterEmail").value,
          password: document.getElementById("authRegisterPassword").value
        })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Registration failed");
      message.textContent = "Account created. Sign in to continue.";
      selectTab("login");
    } catch (error) {
      message.textContent = error.message;
    }
  });
});
