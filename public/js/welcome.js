document.addEventListener("DOMContentLoaded", async () => {
  const feature = document.getElementById("featured-comic");
  const recentGrid = document.getElementById("recent-comics");
  const continueSection = document.getElementById("continue-section");
  const continueGrid = document.getElementById("continue-reading");
  const featuredLink = document.getElementById("featured-link");
  const genres = document.getElementById("home-genres");

  const loadComics = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/comics`);
      if (!response.ok) throw new Error(`Comic request failed (${response.status})`);
      const comics = await response.json();

      if (!Array.isArray(comics) || comics.length === 0) {
        window.FantomixxUI.showState(feature, "The library is waiting for its first comic.");
        window.FantomixxUI.showState(recentGrid, "New additions will appear here.");
        return;
      }

      const featured = comics[0];
      const reading = comics
        .map(comic => {
          try {
            const progress = JSON.parse(localStorage.getItem(`progress_${comic.id}`) || "null");
            return progress?.chapterId ? { comic, progress } : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => Number(b.progress.lastRead || 0) - Number(a.progress.lastRead || 0));

      if (reading.length) {
        continueSection.hidden = false;
        continueGrid.replaceChildren(...reading.slice(0, 4).map(({ comic, progress }) =>
          window.FantomixxUI.makeResumeCard(comic, progress)
        ));
      }

      featuredLink.href = `/chapter?id=${encodeURIComponent(featured.id)}`;
      featuredLink.textContent = "Explore featured comic";

      feature.replaceChildren();
      const link = document.createElement("a");
      link.className = "featured-comic__link";
      link.href = `/chapter?id=${encodeURIComponent(featured.id)}`;
      link.setAttribute("aria-label", `Explore ${featured.title || "featured comic"}`);
      const image = document.createElement("img");
      image.src = window.FantomixxUI.getCover(featured);
      image.alt = featured.title ? `${featured.title} cover` : "Featured comic cover";
      image.fetchPriority = "high";
      image.addEventListener("error", () => {
        image.src = "/assets/default-thumb.png";
      }, { once: true });

      const caption = document.createElement("div");
      caption.className = "featured-comic__caption";
      const title = document.createElement("strong");
      title.textContent = featured.title || "Untitled comic";
      const meta = document.createElement("span");
      meta.textContent = [featured.author, featured.status].filter(Boolean).join(" · ") || "In the Fantomixx library";
      caption.append(title, meta);
      link.append(image);
      feature.append(link, caption);

      recentGrid.replaceChildren();
      const recent = comics.slice(1, 7);
      if (!recent.length) {
        window.FantomixxUI.showState(recentGrid, "More comics will appear here as the library grows.");
      }
      recent.forEach(comic => {
        recentGrid.append(window.FantomixxUI.makeComicCard(comic));
      });
    } catch (error) {
      console.error("Could not load homepage comics:", error);
      window.FantomixxUI.showState(feature, "Featured comics could not be loaded. Try again later.", "error");
      window.FantomixxUI.showState(recentGrid, "Recently added comics could not be loaded.", "error");
    }
  };

  const loadGenres = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/genres`);
      if (!response.ok) throw new Error(`Genre request failed (${response.status})`);
      const genreMap = await response.json();
      const names = Object.keys(genreMap).sort((a, b) => a.localeCompare(b));

      if (!names.length) {
        window.FantomixxUI.showState(genres, "Genres will appear when comics are added.");
        return;
      }

      genres.replaceChildren();
      names.slice(0, 12).forEach(name => {
        const link = document.createElement("a");
        link.className = "genre-chip";
        link.href = `/genre?name=${encodeURIComponent(name)}`;
        link.textContent = name;
        genres.append(link);
      });
    } catch (error) {
      console.error("Could not load homepage genres:", error);
      window.FantomixxUI.showState(genres, "Genres could not be loaded.", "error");
    }
  };

  await Promise.all([loadComics(), loadGenres()]);
});
