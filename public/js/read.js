document.addEventListener("DOMContentLoaded", () => {
  const JSZip = window.JSZip;

  const readerContainer = document.getElementById("reader-container");
  const spinner = document.getElementById("spinner");

  const urlParams = new URLSearchParams(window.location.search);
  const comicId = urlParams.get("comic");
  const chapterId = urlParams.get("chapter");

  if (!comicId || !chapterId) {
    readerContainer.innerHTML = "<p>Comic or chapter not specified.</p>";
    if (spinner) spinner.style.display = "none";
    return;
  }

  if (spinner) spinner.style.display = "flex";

  fetch(`${API_BASE_URL}/comics/${comicId}`)
    .then(async response => {
      if (!response.ok) throw new Error(`Comic request failed (${response.status})`);
      const comic = await response.json();
      if (!comic || !Array.isArray(comic.chapters)) {
        throw new Error("Comic response did not include its chapters.");
      }
      return comic;
    })
    .then(comic => {
      if (!comic) {
        readerContainer.innerHTML = "<p>Comic not found.</p>";
        if (spinner) spinner.style.display = "none";
        return;
      }

      const chapters = comic.chapters;
      const currentIndex = chapters.findIndex(ch => ch.id === chapterId);
      const chapter = chapters[currentIndex];

      if (!chapter) {
        const message = document.createElement("p");
        message.className = "reader-error";
        message.setAttribute("role", "alert");
        message.textContent = "This chapter could not be found.";
        readerContainer.replaceChildren(message);
        if (spinner) spinner.style.display = "none";
        return;
      }

      const toggleWrapper = document.createElement("div");
      toggleWrapper.className = "toggle-wrapper";
      toggleWrapper.innerHTML = `
        <label class="switch">
          <input type="checkbox" id="autoNavToggle" aria-label="Auto-advance to adjacent chapters">
          <span class="slider"></span>
        </label>
        <span>Auto-advance</span>
      `;

      const autoNavToggle = toggleWrapper.querySelector("#autoNavToggle");
      const AUTO_NAV_KEY = "autoNavEnabled";
      autoNavToggle.checked = localStorage.getItem(AUTO_NAV_KEY) === "true";

      autoNavToggle.addEventListener("change", () => {
        localStorage.setItem(AUTO_NAV_KEY, autoNavToggle.checked);
      });

      const header = document.createElement("div");
      header.className = "reader-header";
      const readerTitle = document.createElement("h1");
      readerTitle.textContent = `${comic.title || "Comic"} — ${chapter.title || "Chapter"}`;
      const controls = document.createElement("div");
      controls.className = "reader-controls";
      const backLink = document.createElement("a");
      backLink.className = "reader-control";
      backLink.href = `/chapter?id=${encodeURIComponent(comic.id)}`;
      backLink.textContent = "Details";

      const previousChapter = chapters[currentIndex - 1];
      const nextChapter = chapters[currentIndex + 1];
      const previousLink = document.createElement("a");
      previousLink.className = "reader-control";
      previousLink.textContent = "Previous";
      previousLink.setAttribute("aria-label", "Previous chapter");
      if (previousChapter) {
        previousLink.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(previousChapter.id)}`;
      } else {
        previousLink.setAttribute("aria-disabled", "true");
        previousLink.tabIndex = -1;
      }

      const chapterSelect = document.createElement("select");
      chapterSelect.className = "reader-select";
      chapterSelect.setAttribute("aria-label", "Choose chapter");

      chapters.forEach(ch => {
        const option = document.createElement("option");
        option.value = ch.id;
        option.textContent = ch.title ? `Chapter ${ch.title}` : `Chapter ${ch.order || ""}`;
        if (ch.id === chapter.id) option.selected = true;
        chapterSelect.appendChild(option);
      });

      chapterSelect.addEventListener("change", () => {
        const selectedId = chapterSelect.value;
        if (selectedId !== chapter.id) {
          window.location.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(selectedId)}`;
        }
      });

      const nextLink = document.createElement("a");
      nextLink.className = "reader-control";
      nextLink.textContent = "Next";
      nextLink.setAttribute("aria-label", "Next chapter");
      if (nextChapter) {
        nextLink.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(nextChapter.id)}`;
      } else {
        nextLink.setAttribute("aria-disabled", "true");
        nextLink.tabIndex = -1;
      }

      const fullscreenButton = document.createElement("button");
      fullscreenButton.className = "reader-control";
      fullscreenButton.type = "button";
      fullscreenButton.textContent = "Fullscreen";
      fullscreenButton.setAttribute("aria-label", "Enter fullscreen");
      fullscreenButton.addEventListener("click", async () => {
        try {
          if (document.fullscreenElement) {
            await document.exitFullscreen();
            fullscreenButton.textContent = "Fullscreen";
            fullscreenButton.setAttribute("aria-label", "Enter fullscreen");
          } else {
            await document.documentElement.requestFullscreen();
            fullscreenButton.textContent = "Exit full screen";
            fullscreenButton.setAttribute("aria-label", "Exit fullscreen");
          }
        } catch (error) {
          console.error("Fullscreen could not be changed:", error);
          fullscreenButton.textContent = "Fullscreen unavailable";
          fullscreenButton.disabled = true;
        }
      });

      controls.append(backLink, previousLink, chapterSelect, nextLink, fullscreenButton, toggleWrapper);
      header.append(readerTitle, controls);
      readerContainer.replaceChildren(header);

      const progress = document.createElement("div");
      progress.className = "reader-progress";
      progress.setAttribute("role", "progressbar");
      progress.setAttribute("aria-label", "Reading progress");
      progress.setAttribute("aria-valuemin", "0");
      progress.setAttribute("aria-valuemax", "100");
      progress.setAttribute("aria-valuenow", "0");
      const progressBar = document.createElement("div");
      progressBar.className = "reader-progress__bar";
      progress.append(progressBar);
      readerContainer.append(progress);

      const updateReadingProgress = () => {
        const scrollable = document.documentElement.scrollHeight - window.innerHeight;
        const percent = scrollable > 0 ? Math.min(100, Math.round((window.scrollY / scrollable) * 100)) : 0;
        progressBar.style.width = `${percent}%`;
        progress.setAttribute("aria-valuenow", String(percent));
      };
      window.addEventListener("scroll", updateReadingProgress, { passive: true });
      window.addEventListener("resize", updateReadingProgress);

      // unified imageElements declaration
      let imageElements = [];
      let b2ReaderGeneration = 0;
      let b2AbortController = null;

      if (chapter.cbz) {
        // 📦 CBZ MODE - OPTIMIZED PROGRESSIVE LOADING
        (async () => {
          try {
            console.log("Fetching CBZ for chapter:", chapter.cbz);

            const res = await fetch(chapter.cbz);
            if (!res.ok) throw new Error(`Failed to fetch CBZ: ${res.status}`);

            const arrayBuffer = await res.arrayBuffer();
            const zip = await JSZip.loadAsync(arrayBuffer);

            let entries = [];
            zip.forEach((relativePath, zipEntry) => {
              if (!zipEntry.dir && /\.(png|jpe?g|gif)$/i.test(zipEntry.name)) {
                entries.push(zipEntry);
              }
            });

            if (!entries.length) {
              readerContainer.innerHTML += "<p>No images found in CBZ.</p>";
              if (spinner) spinner.style.display = "none";
              return;
            }

            // --- Hybrid sorting logic ---
            function extractNumber(name) {
              const match = name.match(/(\d{1,5})/);
              return match ? parseInt(match[0], 10) : null;
            }

            function isOrdered(arr) {
              for (let i = 1; i < arr.length; i++) {
                const prev = extractNumber(arr[i - 1].name);
                const curr = extractNumber(arr[i].name);
                if (prev !== null && curr !== null && prev > curr) {
                  return false;
                }
              }
              return true;
            }

            if (!isOrdered(entries)) {
              console.log("Images out of order → applying natural sort...");
              entries.sort((a, b) => {
                const numA = extractNumber(a.name);
                const numB = extractNumber(b.name);
                if (numA !== null && numB !== null) {
                  return numA - numB;
                }
                return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
              });
            } else {
              console.log("Images already in order → no sort applied.");
            }

            // --- PROGRESSIVE RENDERING ---
            const totalImages = entries.length;
            let imagesLoaded = 0;
            let blobUrls = [];
            const INITIAL_LOAD = Math.min(3, totalImages);
            const PAGE_BATCH_SIZE = 5;

            // Create placeholder containers
            const imageContainers = [];
            for (let i = 0; i < totalImages; i++) {
              const container = document.createElement("div");
              container.className = "reader-page-slot";
              container.setAttribute("data-page-index", i);
              readerContainer.appendChild(container);
              imageContainers.push({ container, entry: entries[i], loaded: false, url: null });
            }

            // Render individual page
            async function renderPage(pageIndex) {
              if (pageIndex >= totalImages || imageContainers[pageIndex].loaded) return;
              const { container, entry } = imageContainers[pageIndex];
              try {
                const blob = await entry.async("blob");
                const url = URL.createObjectURL(blob);
                blobUrls.push(url);

                const imageElement = document.createElement("img");
                imageElement.src = url;
                imageElement.alt = `Page ${pageIndex + 1}`;
                imageElement.style.width = "100%";
                imageElement.style.display = "block";
                imageElement.className = "chapter-image";
                imageElement.setAttribute("data-page-index", pageIndex);

                imageElement.onload = () => {
                  imagesLoaded++;
                  if (imagesLoaded === totalImages && spinner) spinner.style.display = "none";
                };

                imageElement.onerror = (e) => {
                  console.error(`Failed to load page ${pageIndex}:`, e);
                  imageElement.alt = `Page ${pageIndex + 1} could not be loaded`;
                  imagesLoaded++;
                  if (imagesLoaded === totalImages && spinner) spinner.style.display = "none";
                };

                container.innerHTML = "";
                container.appendChild(imageElement);
                imageContainers[pageIndex].loaded = true;
                imageContainers[pageIndex].url = url;
              } catch (err) {
                console.error(`Error rendering page ${pageIndex}:`, err);
                imagesLoaded++;
              }
            }

            // Load initial batch
            for (let i = 0; i < INITIAL_LOAD; i++) {
              await renderPage(i);
            }

            if (spinner) spinner.style.display = "none";

            // Lazy load with Intersection Observer
            const observer = new IntersectionObserver((entries) => {
              entries.forEach(entry => {
                if (entry.isIntersecting) {
                  const pageIndex = parseInt(entry.target.getAttribute("data-page-index"));
                  for (let i = pageIndex; i < Math.min(pageIndex + PAGE_BATCH_SIZE, totalImages); i++) {
                    renderPage(i);
                  }
                }
              });
            }, { rootMargin: "300px" });

            imageContainers.forEach(({ container }) => {
              observer.observe(container);
            });

            document.dispatchEvent(new Event("chapterLoaded"));

            // Cleanup on unload
            window.addEventListener("beforeunload", () => {
              observer.disconnect();
              blobUrls.forEach(url => URL.revokeObjectURL(url));
            });

          } catch (err) {
            console.error("Error loading CBZ:", err);
            readerContainer.innerHTML += "<p>Failed to load Chapter.</p>";
            if (spinner) spinner.style.display = "none";
          }
        })();
      } else if (chapter.storageProvider === "b2") {
        // B2 MODE - manifest + backend-mediated page images. The original
        // CBZ is never downloaded; page order is the manifest order, which
        // is the ZIP central-directory order recorded at ingestion.
        const status = document.createElement("p");
        status.className = "reader-status";
        status.setAttribute("role", "status");
        status.textContent = "Loading chapter…";
        readerContainer.append(status);

        const controller = new AbortController();
        b2AbortController = controller;
        const readerToken = ++b2ReaderGeneration;

        (async () => {
          let observer = null;
          try {
            const manifestUrl = chapter.manifestUrl || `/api/chapters/${encodeURIComponent(chapter.id)}/manifest`;
            const manifestRes = await fetch(manifestUrl, { credentials: "same-origin", signal: controller.signal });
            if (readerToken !== b2ReaderGeneration) return;
            if (!manifestRes.ok) throw new Error(`Manifest request failed (${manifestRes.status})`);
            const manifest = await manifestRes.json();
            if (readerToken !== b2ReaderGeneration) return;
            const pages = Array.isArray(manifest.pages) ? manifest.pages : [];
            if (!pages.length) throw new Error("Chapter manifest contains no pages.");

            status.remove();
            if (spinner) spinner.style.display = "none";

            const slots = [];
            const renderPage = (pageIndex) => {
              const slot = slots[pageIndex];
              const page = pages[pageIndex];
              if (!slot || !page || slot.loaded || slot.loading) return;
              slot.loading = true;
              const img = slot.image;
              img.onload = () => {
                slot.loading = false;
                slot.loaded = true;
                slot.container.classList.add("is-loaded");
                if (slot.errorEl) { slot.errorEl.remove(); slot.errorEl = null; }
              };
              img.onerror = () => {
                slot.loading = false;
                slot.loaded = false;
                img.removeAttribute("src");
                if (slot.errorEl) return;
                const wrap = document.createElement("div");
                wrap.className = "reader-page-error";
                wrap.setAttribute("role", "alert");
                const message = document.createElement("p");
                message.textContent = `Page ${pageIndex + 1} could not be loaded.`;
                const retry = document.createElement("button");
                retry.type = "button";
                retry.className = "reader-control";
                retry.textContent = "Retry";
                retry.addEventListener("click", () => {
                  wrap.remove();
                  slot.errorEl = null;
                  renderPage(pageIndex);
                });
                wrap.append(message, retry);
                slot.container.append(wrap);
                slot.errorEl = wrap;
              };
              img.loading = pageIndex === 0 ? "eager" : "lazy";
              img.decoding = "async";
              if (pageIndex === 0) {
                try { img.fetchPriority = "high"; } catch { /* older browsers */ }
              }
              img.src = page.pageUrl || `/api/chapters/${encodeURIComponent(chapter.id)}/pages/${pageIndex}`;
            };

            pages.forEach((page, pageIndex) => {
              const container = document.createElement("div");
              container.className = "reader-page-slot";
              container.setAttribute("data-page-index", String(pageIndex));
              if (page.width && page.height) {
                container.style.aspectRatio = `${page.width} / ${page.height}`;
              }
              const imageElement = document.createElement("img");
              imageElement.className = "chapter-image";
              imageElement.alt = `Page ${pageIndex + 1}`;
              imageElement.style.width = "100%";
              imageElement.style.display = "block";
              imageElement.setAttribute("data-page-index", String(pageIndex));
              container.appendChild(imageElement);
              readerContainer.appendChild(container);
              slots.push({ container, image: imageElement, index: pageIndex, loaded: false, loading: false, errorEl: null });
            });

            observer = new IntersectionObserver((entries) => {
              entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                const pageIndex = Number.parseInt(entry.target.getAttribute("data-page-index"), 10);
                if (!Number.isInteger(pageIndex)) return;
                observer.unobserve(entry.target);
                for (let i = pageIndex; i < Math.min(pageIndex + 5, pages.length); i += 1) {
                  renderPage(i);
                }
              });
            }, { rootMargin: "300px" });
            slots.forEach((slot) => observer.observe(slot.container));

            renderPage(0);
            window.addEventListener("pagehide", () => {
              controller.abort();
              observer?.disconnect();
            }, { once: true });

            document.dispatchEvent(new Event("chapterLoaded"));
          } catch (err) {
            if (readerToken !== b2ReaderGeneration || controller.signal.aborted) return;
            console.error("Error loading B2 chapter:", err);
            status.className = "reader-error";
            status.setAttribute("role", "alert");
            status.textContent = "This chapter could not be loaded. Check your connection and try again.";
            const backLink = document.createElement("a");
            backLink.className = "reader-control";
            backLink.href = `/chapter?id=${encodeURIComponent(comic.id)}`;
            backLink.textContent = "Back to comic details";
            status.append(document.createTextNode(" "), backLink);
            if (spinner) spinner.style.display = "none";
          }
        })();
      } else if (chapter.storageProvider === "b2-invalid") {
        const message = document.createElement("p");
        message.className = "reader-error";
        message.setAttribute("role", "alert");
        message.textContent = "This chapter's media could not be verified. Please try another chapter or contact support.";
        readerContainer.append(message);
        if (spinner) spinner.style.display = "none";
      }
      const chapterKey = `chapter-${chapter.id}`;
      const scrollKey = `${chapterKey}-scroll`;
      const progressKey = `${chapterKey}-progress`;
      const comicProgressKey = `progress_${comic.id}`;

      function initProgressTracking() {
        imageElements = document.querySelectorAll(".chapter-image");

        if (!imageElements.length) {
          console.log("No images found yet, retrying...");
          setTimeout(initProgressTracking, 500);
          return;
        }

        console.log(`Found ${imageElements.length} images for tracking`);

        // Restore last scroll position
        const savedScroll = localStorage.getItem(scrollKey);
        if (savedScroll) {
          setTimeout(() => window.scrollTo(0, parseInt(savedScroll, 10)), 100);
        }

        // Restore last read progress
        const savedProgress = localStorage.getItem(progressKey);
        if (savedProgress && imageElements[savedProgress]) {
          imageElements[savedProgress].classList.add("last-read");
        }

        // Efficient progress tracking with Intersection Observer + debouncing
        let saveProgressTimeout;
        const progressObserver = new IntersectionObserver(
          (entries) => {
            clearTimeout(saveProgressTimeout);

            let currentIndex = 0;
            let maxVisibility = 0;

            entries.forEach(entry => {
              const pageIndex = parseInt(entry.target.getAttribute("data-page-index"));
              const visibility = entry.intersectionRatio;
              if (visibility > maxVisibility) {
                maxVisibility = visibility;
                currentIndex = pageIndex;
              }
            });

            // Debounce progress save
            saveProgressTimeout = setTimeout(() => {
              localStorage.setItem(scrollKey, window.scrollY);
              localStorage.setItem(progressKey, currentIndex);

              // Update comic-level progress for chapter page
              const comicProgress = {
                chapterId: chapter.id,
                pageIndex: currentIndex,
                lastRead: Date.now()
              };
              localStorage.setItem(comicProgressKey, JSON.stringify(comicProgress));

              // Update highlight
              imageElements.forEach((img, i) => {
                if (i === currentIndex) {
                  img.classList.add("last-read");
                } else {
                  img.classList.remove("last-read");
                }
              });
            }, 200);
          },
          { threshold: [0, 0.5, 1] }
        );

        imageElements.forEach(img => progressObserver.observe(img));

        // Cleanup
        window.addEventListener("beforeunload", () => {
          progressObserver.disconnect();
          clearTimeout(saveProgressTimeout);
        });
      }

      // Initialize progress tracking after images load
      document.addEventListener("chapterLoaded", () => {
        initProgressTracking();
      });

      let switched = false;
      let topScrollCount = 0;
      let topScrollTimer;

      window.addEventListener("scroll", () => {
        if (!autoNavToggle.checked || switched) return;

        const nearBottom = window.innerHeight + window.scrollY >= document.body.offsetHeight - 50;
        const nearTop = window.scrollY <= 10;

        if (nearBottom && currentIndex < chapters.length - 1) {
          switched = true;
          const nextChapter = chapters[currentIndex + 1];
          if (confirm("You've reached the end. Go to the next chapter?")) {
            window.location.href = `/read?comic=${comic.id}&chapter=${nextChapter.id}`;
          } else {
            switched = false;
          }
        }

        if (nearTop) {
          topScrollCount++;

          clearTimeout(topScrollTimer);
          topScrollTimer = setTimeout(() => {
            topScrollCount = 0;
          }, 2000);

          if (topScrollCount >= 2 && currentIndex > 0) {
            switched = true;
            const prevChapter = chapters[currentIndex - 1];
            if (confirm("Go back to the previous chapter?")) {
              window.location.href = `/read?comic=${comic.id}&chapter=${prevChapter.id}`;
            } else {
              switched = false;
            }
            topScrollCount = 0;
          }
        }
      });

      document.addEventListener("keydown", (e) => {
        if (e.target.closest?.("input, select, textarea, button, a") || e.altKey || e.ctrlKey || e.metaKey) return;

        if (e.key === "ArrowRight" && currentIndex < chapters.length - 1) {
          const nextChapter = chapters[currentIndex + 1];
          if (confirm("Go to next chapter?")) {
            window.location.href = `/read?comic=${comic.id}&chapter=${nextChapter.id}`;
          }
        }

        if (e.key === "ArrowLeft" && currentIndex > 0) {
          const prevChapter = chapters[currentIndex - 1];
          if (confirm("Go to previous chapter?")) {
            window.location.href = `/read?comic=${comic.id}&chapter=${prevChapter.id}`;
          }
        }

        if (e.key.toLowerCase() === "a") {
          autoNavToggle.checked = !autoNavToggle.checked;
          localStorage.setItem(AUTO_NAV_KEY, autoNavToggle.checked);
          alert(`Auto Navigation ${autoNavToggle.checked ? "enabled" : "disabled"}`);
        }
      });
    })
    .catch(err => {
      const message = document.createElement("p");
      message.className = "reader-error";
      message.setAttribute("role", "alert");
      message.textContent = "This chapter could not be loaded. Check your connection and try again.";
      const backLink = document.createElement("a");
      backLink.className = "reader-control";
      backLink.href = `/chapter?id=${encodeURIComponent(comicId)}`;
      backLink.textContent = "Back to comic details";
      readerContainer.replaceChildren(message, backLink);
      console.error(err);
      if (spinner) spinner.style.display = "none";
    });
});