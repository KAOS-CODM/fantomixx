document.addEventListener("DOMContentLoaded", () => {
  const loadClient = async () => {
    const response = await fetch("/api/public-config", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load account configuration.");
    const config = await response.json();
    if (!config.pocketBaseUrl || typeof window.PocketBase !== "function") {
      throw new Error("PocketBase is not configured for password reset.");
    }

    const client = new window.PocketBase(config.pocketBaseUrl);
    client.autoCancellation(false);
    return client;
  };

  let clientPromise;
  const getClient = () => {
    if (!clientPromise) clientPromise = loadClient();
    return clientPromise;
  };

  window.FantomixxPasswordReset = {
    async request(email) {
      const client = await getClient();
      const results = await Promise.allSettled(
        ["users", "admins"].map(collection =>
          client.collection(collection).requestPasswordReset(email, { requestKey: null })
        )
      );
      if (results.some(result => result.status === "rejected")) {
        throw new Error("Password reset could not be requested. Please try again later.");
      }
    },

    async confirm(collection, token, password, passwordConfirm) {
      if (!["users", "admins"].includes(collection)) {
        throw new Error("This reset link is invalid or expired. Request a new one to continue.");
      }
      const client = await getClient();
      await client.collection(collection).confirmPasswordReset(
        token,
        password,
        passwordConfirm,
        { requestKey: null }
      );
    }
  };
});
