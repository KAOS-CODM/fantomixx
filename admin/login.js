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

    window.location.href = "/admin";
  } catch (e) {
    error.textContent = "Login error - please try again";
    console.error("Login error:", e);
  }
}

document.getElementById("loginBtn").addEventListener("click", submitLogin);
document.getElementById("password").addEventListener("keydown", event => {
  if (event.key === "Enter") submitLogin();
});