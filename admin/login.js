async function submitLogin() {
  const email = document.getElementById("username").value.trim();
  const password = document.getElementById("password").value.trim();
  const error = document.getElementById("errorMsg");

  if (!email || !password) {
    error.textContent = "Email and password required";
    return;
  }

  try {
    const response = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email, password })
    });

    if (!response.ok) {
      const result = await response.json().catch(() => null);
      error.textContent = result?.error || "Sign-in failed";
      return;
    }

    const requested = new URLSearchParams(window.location.search).get("next");
    let destination = "/admin";
    if (requested && requested.startsWith("/") && !requested.startsWith("//") && !requested.includes("\\")) {
      try {
        const url = new URL(requested, window.location.origin);
        if (url.origin === window.location.origin) {
          destination = `${url.pathname}${url.search}${url.hash}`;
        }
      } catch {
        // Keep the safe default destination.
      }
    }
    window.location.href = destination;
  } catch (e) {
    error.textContent = "Login error - please try again";
    console.error("Login error:", e);
  }
}

document.getElementById("loginBtn").addEventListener("click", submitLogin);
document.getElementById("password").addEventListener("keydown", event => {
  if (event.key === "Enter") submitLogin();
});