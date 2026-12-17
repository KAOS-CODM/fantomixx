document.addEventListener("DOMContentLoaded", () => {
  const JSZip = window.JSZip;

  const readerContainer = document.getElementById("reader-container");

  const urlParams = new URLSearchParams(window.location.search);
  const comicId = urlParams.get("comic");
  const chapterId = urlParams.get("chapter");

  if (!comicId || !chapterId) {
    readerContainer.innerHTML = "<p>Comic or chapter not specified.</p>";
        return;
  }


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

      const pageIndicator = document.createElement("span");
      pageIndicator.id = "page-indicator";
      pageIndicator.className = "reader-page-indicator";
      pageIndicator.setAttribute("aria-live", "off");
      pageIndicator.hidden = true;

      chapters.forEach(ch => {
        const option = document.createElement("option");
        option.value = ch.id;
        const cleanTitle = ch.title ? String(ch.title).replace(/^chapter\s+/i, "") : "";
        option.textContent = cleanTitle ? `Chapter ${cleanTitle}` : `Chapter ${ch.order || ""}`;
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

      controls.append(backLink, previousLink, pageIndicator, chapterSelect, nextLink, fullscreenButton, toggleWrapper);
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

      // --- Reading-progress registry -------------------------------------------
      // One tracked image per page index, latest intersection ratio per page,
      // and the current page derived from the latest state of *all* pages
      // (not just the latest observer callback batch).
      const progressState = {
        registered: new Map(), // pageIndex -> img element
        ratios: new Map(), // pageIndex -> latest intersectionRatio
        currentIndex: 0,
        totalPages: 0,
        observer: null,
        mutationObserver: null,
        timer: null
      };

      function updatePageIndicator(pageIndex) {
        if (!pageIndicator || !progressState.totalPages) return;
        pageIndicator.textContent = `Page ${pageIndex + 1} / ${progressState.totalPages}`;
        pageIndicator.hidden = false;
      }

      function applyLastReadHighlight() {
        progressState.registered.forEach((img, idx) => {
          img.classList.toggle("last-read", idx === progressState.currentIndex);
        });
      }

      function registerProgressImage(img) {
        const idx = Number.parseInt(img.getAttribute("data-page-index"), 10);
        if (!Number.isInteger(idx) || idx < 0) return;
        progressState.registered.set(idx, img);
        if (idx === progressState.currentIndex) img.classList.add("last-read");
        if (progressState.observer) progressState.observer.observe(img);
      }

      function computeCurrentPageIndex() {
        let best = -1;
        let bestDistance = Infinity;
        let bestRatio = -1;
        const viewportCenter = window.innerHeight / 2;
        progressState.registered.forEach((img, idx) => {
          const rect = typeof img.getBoundingClientRect === "function" ? img.getBoundingClientRect() : null;
          if (rect && rect.height > 0) {
            if (rect.bottom <= 0 || rect.top >= window.innerHeight) return;
            const distance = Math.abs((rect.top + rect.bottom) / 2 - viewportCenter);
            const visible = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
            const ratio = Math.max(0, Math.min(1, visible / rect.height));
            if (distance < bestDistance || (distance === bestDistance && ratio > bestRatio)) {
              best = idx; bestDistance = distance; bestRatio = ratio;
            }
          } else {
            const ratio = progressState.ratios.get(idx) || 0;
            if (ratio > 0 && (ratio > bestRatio || (ratio === bestRatio && (best < 0 || idx < best)))) {
              best = idx; bestRatio = ratio;
            }
          }
        });
        return best >= 0 ? best : progressState.currentIndex;
      }

      function saveProgressNow() {
        progressState.currentIndex = computeCurrentPageIndex();
        localStorage.setItem(scrollKey, window.scrollY);
        localStorage.setItem(progressKey, progressState.currentIndex);
        localStorage.setItem(comicProgressKey, JSON.stringify({
          chapterId: chapter.id,
          pageIndex: progressState.currentIndex,
          lastRead: Date.now()
        }));
        applyLastReadHighlight();
        updatePageIndicator(progressState.currentIndex);
      }

      function scheduleProgressSave() {
        clearTimeout(progressState.timer);
        progressState.timer = setTimeout(saveProgressNow, 200);
      }

      if (chapter.cbz) {
        // 📦 CBZ MODE - OPTIMIZED PROGRESSIVE LOADING
        (async () => {
          const status = document.createElement("p");
          status.className = "reader-status";
          status.setAttribute("role", "status");
          status.textContent = "Loading chapter…";
          readerContainer.append(status);
          try {
            const res = await fetch(chapter.cbz);
            if (!res.ok) throw new Error(`Failed to fetch CBZ: ${res.status}`);

            const arrayBuffer = await res.arrayBuffer();
            status.textContent = "Preparing pages…";
            const zip = await JSZip.loadAsync(arrayBuffer);

            let entries = [];
            zip.forEach((relativePath, zipEntry) => {
              if (!zipEntry.dir && /\.(png|jpe?g|gif)$/i.test(zipEntry.name)) {
                entries.push(zipEntry);
              }
            });

            if (!entries.length) {
              status.className = "reader-error";
              status.setAttribute("role", "alert");
              status.textContent = "No images found in this chapter.";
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
              entries.sort((a, b) => {
                const numA = extractNumber(a.name);
                const numB = extractNumber(b.name);
                if (numA !== null && numB !== null) {
                  return numA - numB;
                }
                return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
              });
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
                  if (imageElement.naturalWidth > 0 && imageElement.naturalHeight > 0) {
                    container.style.aspectRatio = `${imageElement.naturalWidth} / ${imageElement.naturalHeight}`;
                  }
                };

                imageElement.onerror = (e) => {
                  console.error(`Failed to load page ${pageIndex}:`, e);
                  imageElement.alt = `Page ${pageIndex + 1} could not be loaded`;
                  imagesLoaded++;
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

            status.remove();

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
            status.className = "reader-error";
            status.setAttribute("role", "alert");
            status.textContent = "Failed to load chapter. Check your connection and try again.";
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
                      }
        })();
      } else if (chapter.storageProvider === "b2-invalid") {
        const message = document.createElement("p");
        message.className = "reader-error";
        message.setAttribute("role", "alert");
        message.textContent = "This chapter's media could not be verified. Please try another chapter or contact support.";
        readerContainer.append(message);
              } else {
        // Legacy provider with no usable CBZ (or an unknown provider):
        // surface an error instead of a silently blank reader.
        const message = document.createElement("p");
        message.className = "reader-error";
        message.setAttribute("role", "alert");
        message.textContent = "This chapter could not be loaded. It may not have media available.";
        readerContainer.append(message);
      }
      const chapterKey = `chapter-${chapter.id}`;
      const scrollKey = `${chapterKey}-scroll`;
      const progressKey = `${chapterKey}-progress`;
      const comicProgressKey = `progress_${comic.id}`;

      function initProgressTracking() {
        if (progressState.observer) return;
        imageElements = document.querySelectorAll(".chapter-image");

        if (!imageElements.length) {
          setTimeout(initProgressTracking, 500);
          return;
        }

        const slotElements = document.querySelectorAll(".reader-page-slot");
        progressState.totalPages = slotElements.length || imageElements.length;

        const savedProgress = Number.parseInt(localStorage.getItem(progressKey), 10);
        const hasSavedIndex = Number.isInteger(savedProgress) && savedProgress >= 0 &&
          savedProgress < progressState.totalPages;
        progressState.currentIndex = hasSavedIndex ? savedProgress : 0;

        imageElements.forEach(registerProgressImage);
        updatePageIndicator(progressState.currentIndex);

        progressState.observer = new IntersectionObserver((entries) => {
          entries.forEach((entry) => {
            const pageIndex = Number.parseInt(entry.target.getAttribute("data-page-index"), 10);
            if (!Number.isInteger(pageIndex)) return;
            if (entry.intersectionRatio > 0) progressState.ratios.set(pageIndex, entry.intersectionRatio);
            else progressState.ratios.delete(pageIndex);
          });
          scheduleProgressSave();
        }, { threshold: [0, 0.5, 1] });
        progressState.registered.forEach((img) => progressState.observer.observe(img));

        // Register images rendered after initialization (legacy lazy batches).
        if (typeof MutationObserver !== "undefined") {
          progressState.mutationObserver = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              for (const node of mutation.addedNodes) {
                if (node.nodeType !== 1) continue;
                if (node.classList?.contains("chapter-image")) registerProgressImage(node);
                node.querySelectorAll?.(".chapter-image").forEach(registerProgressImage);
              }
            }
          });
          progressState.mutationObserver.observe(readerContainer, { childList: true, subtree: true });
        }

        window.addEventListener("scroll", scheduleProgressSave, { passive: true });

        // Restore: the saved page slot is the primary anchor once it has a
        // usable layout; the saved pixel offset is the compatibility fallback.
        const savedScroll = localStorage.getItem(scrollKey);
        const pixelFallback = () => {
          const y = Number.parseInt(savedScroll, 10);
          if (Number.isFinite(y)) window.scrollTo(0, y);
        };
        if (hasSavedIndex) {
          const attemptRestore = (attemptsLeft) => {
            const slot = [...document.querySelectorAll(".reader-page-slot")]
              .find((el) => el.getAttribute("data-page-index") === String(savedProgress));
            const target = slot || progressState.registered.get(savedProgress);
            if (target) {
              const rect = typeof target.getBoundingClientRect === "function"
                ? target.getBoundingClientRect()
                : null;
              if (!rect || rect.height > 0) {
                target.scrollIntoView({ block: "start" });
                return;
              }
            }
            if (attemptsLeft > 0) {
              setTimeout(() => attemptRestore(attemptsLeft - 1), 150);
              return;
            }
            pixelFallback();
          };
          attemptRestore(10);
        } else if (savedScroll !== null) {
          setTimeout(pixelFallback, 100);
        }

        // Flush the latest position before unload, then clean up observers.
        window.addEventListener("beforeunload", () => {
          clearTimeout(progressState.timer);
          saveProgressNow();
          progressState.observer?.disconnect();
          progressState.mutationObserver?.disconnect();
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
          });
});