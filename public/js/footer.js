document.addEventListener("DOMContentLoaded", async () => {
  const target = document.getElementById("dynamic-footer");
  if (!target) return;

  try {
    const response = await fetch(`${API_BASE_URL}/footer`);
    if (!response.ok) throw new Error(`Footer request failed (${response.status})`);
    const data = await response.json();
    const footer = document.createElement("footer");
    footer.className = "site-footer";

    const copy = document.createElement("p");
    copy.className = "footer-copy";
    copy.textContent = String(data.text || "")
      .replace(/&copy;/gi, "©")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const links = document.createElement("nav");
    links.className = "footer-links";
    links.setAttribute("aria-label", "Footer");
    const currentRoutes = {
      Home: "/index",
      Comics: "/comic",
      About: "/about",
      Contact: "/contact"
    };
    (Array.isArray(data.links) ? data.links : []).forEach(item => {
      const link = document.createElement("a");
      link.className = "footer-link";
      link.href = item.href === "/#" || item.href === "/comics"
        ? currentRoutes[item.label] || item.href
        : item.href;
      link.textContent = item.label;
      links.append(link);
    });

    footer.append(copy, links);
    target.replaceChildren(footer);
  } catch (error) {
    console.error("Could not load footer:", error);
    target.textContent = "";
  }
});
