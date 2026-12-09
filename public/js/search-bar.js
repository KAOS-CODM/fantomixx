class SearchBar extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `
      <form class="search-form" role="search">
        <input class="search-input" type="search" name="q" placeholder="Search comics"
          aria-label="Search comics">
        <button class="search-button" type="submit">Search</button>
      </form>
    `;

    const form = this.querySelector("form");
    const input = this.querySelector("input");
    const params = new URLSearchParams(window.location.search);
    input.value = params.get("q") || "";

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const query = input.value.trim();
      const onCatalogPage = ["/comic", "/latest", "/genre"].includes(
        window.location.pathname.replace(/\/$/, "")
      );

      if (onCatalogPage) {
        this.dispatchEvent(new CustomEvent("fantomixx:search", {
          bubbles: true,
          detail: { query }
        }));
        return;
      }

      window.location.href = `/comic${query ? `?q=${encodeURIComponent(query)}` : ""}`;
    });

    input.addEventListener("input", () => {
      const onCatalogPage = ["/comic", "/latest", "/genre"].includes(
        window.location.pathname.replace(/\/$/, "")
      );

      if (onCatalogPage) {
        this.dispatchEvent(new CustomEvent("fantomixx:search", {
          bubbles: true,
          detail: { query: input.value.trim() }
        }));
      }
    });
  }
}

if (!customElements.get("search-bar")) {
  customElements.define("search-bar", SearchBar);
}
