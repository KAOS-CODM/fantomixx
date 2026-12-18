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

      // --- Reading modes -----------------------------------------------------
      // `readerMode` is an independent preference: it never touches the
      // chapter progress keys. Spreads are an optional paged-mode enhancement.
      const MODE_STORAGE_KEY = "readerMode";
      const SPREAD_STORAGE_KEY = "readerSpread";
      const READING_MODES = ["strip", "paged-LTR", "paged-RTL"];
      const savedReadingMode = localStorage.getItem(MODE_STORAGE_KEY);
      let readingMode = READING_MODES.includes(savedReadingMode) ? savedReadingMode : "strip";
      let spreadEnabled = localStorage.getItem(SPREAD_STORAGE_KEY) === "true";
      const isPagedMode = () => readingMode !== "strip";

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

      // Page changes are announced deliberately (paged modes only), never on
      // every scroll-driven update.
      const pageAnnouncer = document.createElement("span");
      pageAnnouncer.className = "reader-visually-hidden";
      pageAnnouncer.setAttribute("role", "status");
      pageAnnouncer.setAttribute("aria-live", "polite");

      const modeSelect = document.createElement("select");
      modeSelect.className = "reader-select reader-mode-select";
      modeSelect.id = "reader-mode";
      modeSelect.setAttribute("aria-label", "Reading mode");
      [
        ["strip", "Strip"],
        ["paged-LTR", "Paged · LTR"],
        ["paged-RTL", "Paged · RTL"]
      ].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        if (value === readingMode) option.selected = true;
        modeSelect.appendChild(option);
      });
      modeSelect.addEventListener("change", () => setReadingMode(modeSelect.value));

      const spreadToggleWrapper = document.createElement("label");
      spreadToggleWrapper.className = "reader-spread-toggle";
      spreadToggleWrapper.hidden = readingMode === "strip";
      const spreadToggle = document.createElement("input");
      spreadToggle.type = "checkbox";
      spreadToggle.checked = spreadEnabled;
      spreadToggle.setAttribute("aria-label", "Show two-page spreads when pages are landscape");
      spreadToggle.addEventListener("change", () => setSpreadEnabled(spreadToggle.checked));
      spreadToggleWrapper.append(spreadToggle, document.createTextNode("Spread"));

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

      controls.append(
        backLink, previousLink, pageIndicator, chapterSelect, modeSelect,
        nextLink, fullscreenButton, toggleWrapper, spreadToggleWrapper, pageAnnouncer
      );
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

      // Paged-mode chrome: visible prev/next controls plus unobtrusive side
      // tap zones. Zones sit below the header in stacking order so they can
      // never swallow clicks meant for controls.
      const pageNav = document.createElement("div");
      pageNav.className = "reader-page-nav";
      pageNav.hidden = true;
      const pagePrevButton = document.createElement("button");
      pagePrevButton.type = "button";
      pagePrevButton.className = "reader-control reader-page-nav__button";
      pagePrevButton.setAttribute("aria-label", "Previous page");
      const pageNextButton = document.createElement("button");
      pageNextButton.type = "button";
      pageNextButton.className = "reader-control reader-page-nav__button";
      pageNextButton.setAttribute("aria-label", "Next page");
      pagePrevButton.addEventListener("click", () => navigatePage(-1));
      pageNextButton.addEventListener("click", () => navigatePage(1));
      const segmentStatus = document.createElement("span");
      segmentStatus.className = "reader-segment-status";
      segmentStatus.hidden = true;
      segmentStatus.setAttribute("aria-hidden", "true");
      pageNav.append(pagePrevButton, segmentStatus, pageNextButton);

      const tapZones = document.createElement("div");
      tapZones.className = "reader-page-zones";
      tapZones.hidden = true;
      const tapZone = (side) => {
        const zone = document.createElement("button");
        zone.type = "button";
        zone.className = `reader-tap-zone reader-tap-zone--${side}`;
        zone.tabIndex = -1;
        zone.setAttribute("aria-hidden", "true");
        zone.addEventListener("click", () => {
          navigatePage(zone.dataset.action === "next" ? 1 : -1);
        });
        return zone;
      };
      const leftZone = tapZone("left");
      const rightZone = tapZone("right");
      tapZones.append(leftZone, rightZone);

      readerContainer.tabIndex = -1;
      readerContainer.append(tapZones, pageNav);

      const updateReadingProgress = () => {
        if (isPagedMode() && progressState.totalPages) {
          const percent = Math.min(100, Math.round(((progressState.currentIndex + 1) / progressState.totalPages) * 100));
          progressBar.style.width = `${percent}%`;
          progress.setAttribute("aria-valuenow", String(percent));
          return;
        }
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

      // Manifest metadata (B2) for spread suitability; legacy pages fall back
      // to the natural dimensions of their loaded images.
      let chapterPagesMeta = [];
      // Set by each rendering branch so paged navigation can ask for a page
      // through the existing R3 cache/JSZip pipeline instead of bypassing it.
      let requestPageRender = null;

      // R6: tall-image segmentation is presentation-only. The canonical page
      // index never changes; segment positions are temporary in-memory state
      // keyed by that canonical index.
      const SEGMENT_MIN_SCREENFULS = 2.5;
      const segmentPositions = new Map(); // canonical page index -> segment index
      let activeSegment = null; // { index, count, segmentHeight, displayHeight }

      function updatePageIndicator(pageIndex) {
        if (!pageIndicator || !progressState.totalPages) return;
        const index = Math.max(0, Math.min(progressState.totalPages - 1, Number(pageIndex) || 0));
        const partner = spreadPartnerFor(index);
        if (partner !== null) {
          const first = Math.min(index, partner) + 1;
          const last = Math.max(index, partner) + 1;
          pageIndicator.textContent = `Pages ${first}–${last} / ${progressState.totalPages}`;
        } else {
          pageIndicator.textContent = `Page ${index + 1} / ${progressState.totalPages}`;
        }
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
            // A tall page can span many viewports, so its geometric centre is
            // far away even while it fills the screen. Prefer the page that
            // actually contains the viewport centre; only then use distance.
            const coversCenter = rect.top <= viewportCenter && rect.bottom >= viewportCenter;
            const distance = coversCenter ? 0 : Math.abs((rect.top + rect.bottom) / 2 - viewportCenter);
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
        // In paged modes the active page is explicit; deriving it from the
        // viewport would be wrong because non-active pages are hidden. The
        // stored value stays the canonical manifest index.
        if (!isPagedMode()) {
          progressState.currentIndex = computeCurrentPageIndex();
          localStorage.setItem(scrollKey, window.scrollY);
        }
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

      // --- Paged reading modes ----------------------------------------------
      function pageSlots() {
        return [...document.querySelectorAll(".reader-page-slot")];
      }

      function pageDimensions(index) {
        const meta = chapterPagesMeta[index];
        if (meta && Number(meta.width) > 0 && Number(meta.height) > 0) {
          return { width: Number(meta.width), height: Number(meta.height) };
        }
        const img = pageSlots()[index]?.querySelector?.(".chapter-image");
        if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
          return { width: img.naturalWidth, height: img.naturalHeight };
        }
        return null;
      }

      // Deterministic pairing anchored at the start of the chapter: the first
      // page is always alone (cover convention), then [1,2], [3,4], ... Only
      // pairs where both pages are landscape are eligible. Pairing never
      // reorders or renumbers manifest entries; the active page remains the
      // exact canonical index the reader is on.
      function spreadRangeFor(index) {
        if (!spreadEnabled || !isPagedMode()) return null;
        if (!Number.isInteger(index) || index <= 0 || index >= progressState.totalPages) return null;
        const start = index % 2 === 1 ? index : index - 1;
        const end = start + 1;
        if (end >= progressState.totalPages) return null;
        const first = pageDimensions(start);
        const second = pageDimensions(end);
        if (!first || !second) return null;
        const landscape = (dims) => dims.width > dims.height;
        if (!landscape(first) || !landscape(second)) return null;
        // A page that needs segmented presentation must never share a spread.
        if (pageNeedsSegmentation(start) || pageNeedsSegmentation(end)) return null;
        return { start, end };
      }

      function spreadPartnerFor(index) {
        const range = spreadRangeFor(index);
        if (!range) return null;
        return range.start === index ? range.end : range.start;
      }

      // --- Tall-image presentation (R6) ------------------------------------
      // A very tall image is shown through viewport-sized segments of the
      // same <img> element and the same R3 Blob URL. Nothing is regenerated,
      // re-fetched, or renumbered.
      function getStageMetrics() {
        const slot = pageSlots()[progressState.currentIndex] || pageSlots()[0];
        const rect = typeof slot?.getBoundingClientRect === "function" ? slot.getBoundingClientRect() : null;
        const rawWidth = rect && rect.width > 0 ? rect.width : (window.innerWidth || 1024);
        const rawHeight = rect && rect.height > 0
          ? rect.height
          : Math.max(260, (window.innerHeight || 768) - 260);
        return {
          width: Math.max(120, rawWidth - 8),
          height: Math.max(200, rawHeight - 8)
        };
      }

      function computeSegmentPlan(index) {
        if (!isPagedMode()) return null;
        const dims = pageDimensions(index);
        if (!dims) return null;
        const stage = getStageMetrics();
        const displayWidth = Math.min(stage.width, dims.width);
        const displayHeight = dims.height * (displayWidth / dims.width);
        if (!(displayHeight >= stage.height * SEGMENT_MIN_SCREENFULS)) return null;
        return {
          displayWidth,
          displayHeight,
          segmentHeight: stage.height,
          count: Math.max(2, Math.ceil(displayHeight / stage.height))
        };
      }

      function pageNeedsSegmentation(index) {
        return computeSegmentPlan(index) !== null;
      }

      function resetSegmentPresentation(slot, img) {
        if (!slot) return;
        slot.classList.remove("is-segmented");
        const image = img || slot.querySelector?.(".chapter-image");
        if (image?.style) {
          image.style.width = "100%";
          image.style.maxWidth = "";
          image.style.maxHeight = "";
          image.style.transform = "";
        }
      }

      function applySegmentPresentation(index, entry = null) {
        activeSegment = null;
        const slot = pageSlots()[index];
        if (!slot) return null;
        const img = slot.querySelector?.(".chapter-image");
        const plan = computeSegmentPlan(index);
        if (!plan || !img) {
          resetSegmentPresentation(slot, img);
          return null;
        }
        let segment = segmentPositions.get(index);
        if (entry === "last") segment = plan.count - 1;
        else if (entry === "first" || !Number.isInteger(segment)) segment = 0;
        segment = Math.max(0, Math.min(plan.count - 1, segment));
        segmentPositions.set(index, segment);

        const offset = Math.min(segment * plan.segmentHeight, plan.displayHeight - plan.segmentHeight);
        slot.classList.add("is-segmented");
        img.style.width = `${Math.round(plan.displayWidth)}px`;
        img.style.maxWidth = "none";
        img.style.maxHeight = "none";
        img.style.transform = `translateY(${-Math.round(offset)}px)`;
        activeSegment = {
          index: segment,
          count: plan.count,
          segmentHeight: plan.segmentHeight,
          displayHeight: plan.displayHeight
        };
        return activeSegment;
      }

      function updateSegmentStatus() {
        if (!segmentStatus) return;
        if (activeSegment && activeSegment.count > 1) {
          segmentStatus.hidden = false;
          segmentStatus.textContent = `Segment ${activeSegment.index + 1} / ${activeSegment.count}`;
        } else {
          segmentStatus.hidden = true;
          segmentStatus.textContent = "";
        }
      }

      function refreshSpreadLayout() {
        if (isPagedMode() && progressState.totalPages) {
          renderPagedPage(progressState.currentIndex);
        }
      }

      // Viewport changes alter how many segments a tall page needs; keep the
      // canonical page and clamp the remembered segment.
      let segmentResizeTimer = null;
      window.addEventListener("resize", () => {
        clearTimeout(segmentResizeTimer);
        segmentResizeTimer = setTimeout(() => {
          if (isPagedMode() && progressState.totalPages) {
            renderPagedPage(progressState.currentIndex);
          }
        }, 150);
      });

      function updateZoneLabels() {
        const rtl = readingMode === "paged-RTL";
        leftZone.dataset.action = rtl ? "next" : "prev";
        rightZone.dataset.action = rtl ? "prev" : "next";
        leftZone.setAttribute("aria-label", rtl ? "Next page" : "Previous page");
        rightZone.setAttribute("aria-label", rtl ? "Previous page" : "Next page");
      }

      function updateNavButtonLabels() {
        const rtl = readingMode === "paged-RTL";
        pagePrevButton.textContent = rtl ? "Prev ›" : "‹ Prev";
        pageNextButton.textContent = rtl ? "‹ Next" : "Next ›";
        pagePrevButton.setAttribute("aria-label", "Previous page");
        pageNextButton.setAttribute("aria-label", "Next page");
        pageNav.classList.toggle("reader-page-nav--rtl", rtl);
      }

      function announcePage(index, partner) {
        if (!pageAnnouncer) return;
        const base = partner !== null && partner !== undefined
          ? `Pages ${Math.min(index, partner) + 1} and ${Math.max(index, partner) + 1} of ${progressState.totalPages}`
          : `Page ${index + 1} of ${progressState.totalPages}`;
        pageAnnouncer.textContent = activeSegment && activeSegment.count > 1
          ? `${base}, segment ${activeSegment.index + 1} of ${activeSegment.count}`
          : base;
      }

      function announceSegment(index) {
        if (!pageAnnouncer || !activeSegment) return;
        pageAnnouncer.textContent = `Page ${index + 1} of ${progressState.totalPages}, segment ${activeSegment.index + 1} of ${activeSegment.count}`;
      }

      function updatePageNavState(index) {
        const range = spreadRangeFor(index);
        const start = range ? range.start : index;
        const end = range ? range.end : index;
        const atFirstSegment = !activeSegment || activeSegment.index <= 0;
        const atLastSegment = !activeSegment || activeSegment.index >= activeSegment.count - 1;
        pagePrevButton.disabled = start <= 0 && atFirstSegment;
        pageNextButton.disabled = end >= progressState.totalPages - 1 && atLastSegment;
        pagePrevButton.setAttribute("aria-disabled", String(pagePrevButton.disabled));
        pageNextButton.setAttribute("aria-disabled", String(pageNextButton.disabled));
      }

      function applyModeChrome() {
        const paged = isPagedMode();
        readerContainer.classList.toggle("reader-paged", paged);
        document.body.classList.toggle("reader-paged-active", paged);
        document.documentElement.classList.toggle("reader-paged-active", paged);
        readerContainer.dataset.readerDirection = readingMode === "paged-RTL" ? "rtl" : "ltr";
        pageNav.hidden = !paged;
        tapZones.hidden = !paged;
        spreadToggleWrapper.hidden = !paged;
        updateZoneLabels();
        updateNavButtonLabels();
      }

      function renderPagedPage(index, options = {}) {
        if (!progressState.totalPages) return;
        const clamped = Math.max(0, Math.min(progressState.totalPages - 1, Number(index) || 0));
        const partner = spreadPartnerFor(clamped);
        progressState.currentIndex = clamped;

        pageSlots().forEach((slot) => {
          const slotIndex = Number.parseInt(slot.getAttribute("data-page-index"), 10);
          const active = slotIndex === clamped || (partner !== null && slotIndex === partner);
          if (!active) resetSegmentPresentation(slot);
          slot.classList.toggle("is-active-page", active);
          slot.classList.toggle("is-spread-page", partner !== null && active);
        });
        readerContainer.classList.toggle("reader-spread-active", partner !== null);

        requestPageRender?.(clamped, "visible");
        if (partner !== null) requestPageRender?.(partner, "visible");

        applySegmentPresentation(clamped, options.segmentEntry || null);
        updatePageIndicator(clamped);
        applyLastReadHighlight();
        updatePageNavState(clamped);
        updateSegmentStatus();
        updateReadingProgress();
        if (options.announce) announcePage(clamped, partner);
        scheduleProgressSave();
      }

      // Programmatic reader jumps must not animate: a smooth scroll would let
      // the debounced progress save record an intermediate page.
      function scrollSlotIntoView(slot) {
        if (!slot) return;
        const root = document.documentElement;
        const previous = root?.style?.scrollBehavior;
        if (root?.style) root.style.scrollBehavior = "auto";
        slot.scrollIntoView({ block: "start" });
        if (root?.style) root.style.scrollBehavior = previous || "";
      }

      function goToPage(index, options = {}) {
        if (!progressState.totalPages) return;
        const clamped = Math.max(0, Math.min(progressState.totalPages - 1, Number(index) || 0));
        if (isPagedMode()) {
          renderPagedPage(clamped, options);
          return;
        }
        progressState.currentIndex = clamped;
        scrollSlotIntoView(pageSlots()[clamped]);
        updatePageIndicator(clamped);
        applyLastReadHighlight();
        scheduleProgressSave();
      }

      function navigatePage(direction) {
        if (!isPagedMode() || !progressState.totalPages) return;
        const index = progressState.currentIndex;
        try { readerContainer.focus({ preventScroll: true }); } catch { /* older browsers */ }

        // Segments of the current tall page come before crossing the page
        // boundary, in both LTR and RTL (reading a tall image is top→bottom).
        if (activeSegment && activeSegment.count > 1) {
          if (direction > 0 && activeSegment.index < activeSegment.count - 1) {
            segmentPositions.set(index, activeSegment.index + 1);
            renderPagedPage(index);
            announceSegment(index);
            return;
          }
          if (direction < 0 && activeSegment.index > 0) {
            segmentPositions.set(index, activeSegment.index - 1);
            renderPagedPage(index);
            announceSegment(index);
            return;
          }
        }

        const range = spreadRangeFor(index);
        const start = range ? range.start : index;
        const end = range ? range.end : index;
        const target = direction > 0 ? end + 1 : start - 1;
        if (target < 0 || target >= progressState.totalPages) return;
        renderPagedPage(target, { announce: true, segmentEntry: direction > 0 ? "first" : "last" });
      }

      function applyReadingModeLayout(logicalPage) {
        applyModeChrome();
        if (isPagedMode()) {
          renderPagedPage(logicalPage);
          return;
        }
        pageSlots().forEach((slot) => {
          slot.classList.remove("is-active-page", "is-spread-page");
          resetSegmentPresentation(slot);
        });
        readerContainer.classList.remove("reader-spread-active");
        activeSegment = null;
        updateSegmentStatus();
        progressState.currentIndex = logicalPage;
        updatePageIndicator(logicalPage);
        applyLastReadHighlight();
        updateReadingProgress();
        scheduleProgressSave();
        const slot = pageSlots()[logicalPage];
        if (slot) setTimeout(() => scrollSlotIntoView(slot), 0);
      }

      function setReadingMode(mode) {
        const next = READING_MODES.includes(mode) ? mode : "strip";
        const current = progressState.totalPages
          ? (isPagedMode() ? progressState.currentIndex : computeCurrentPageIndex())
          : 0;
        readingMode = next;
        modeSelect.value = next;
        localStorage.setItem(MODE_STORAGE_KEY, next);
        spreadToggleWrapper.hidden = next === "strip";
        if (progressState.totalPages) applyReadingModeLayout(current);
      }

      function setSpreadEnabled(enabled) {
        spreadEnabled = Boolean(enabled);
        spreadToggle.checked = spreadEnabled;
        localStorage.setItem(SPREAD_STORAGE_KEY, String(spreadEnabled));
        if (isPagedMode() && progressState.totalPages) {
          renderPagedPage(progressState.currentIndex);
        } else {
          updatePageIndicator(progressState.currentIndex);
        }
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
                  refreshSpreadLayout();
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

            requestPageRender = (pageIndex) => {
              if (Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < totalImages) {
                renderPage(pageIndex);
              }
            };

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

        // Session media cache indicator: compact visible text plus a separate
        // live region that only announces meaningful state changes.
        const cacheStatus = document.createElement("span");
        cacheStatus.className = "reader-cache-status";
        cacheStatus.hidden = true;
        cacheStatus.setAttribute("aria-hidden", "true");
        const cacheAnnouncer = document.createElement("span");
        cacheAnnouncer.className = "reader-visually-hidden";
        cacheAnnouncer.setAttribute("role", "status");
        cacheAnnouncer.setAttribute("aria-live", "polite");
        controls.append(cacheStatus, cacheAnnouncer);

        const setCacheStatus = (text, state) => {
          cacheStatus.hidden = false;
          cacheStatus.textContent = text;
          if (state) cacheStatus.dataset.state = state;
        };

        const cacheApi = window.FantomixxSessionCache;
        let sessionCache = null;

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

            // Version is part of the cache identity; the manifest page URL
            // carries it even when the manifest projection does not.
            const versionMatch = typeof pages[0]?.pageUrl === "string" ? pages[0].pageUrl.match(/[?&]v=(\d+)/) : null;
            const manifestVersion = Number.isInteger(manifest.version) && manifest.version > 0
              ? manifest.version
              : (versionMatch ? Number(versionMatch[1]) : 1);

            const updateCacheIndicator = (info = {}) => {
              const cached = Number.isInteger(info.cached) ? info.cached : 0;
              const total = Number.isInteger(info.total) ? info.total : pages.length;
              if (info.complete) {
                setCacheStatus("Available offline this session", "complete");
                if (cacheAnnouncer.textContent !== "Chapter available offline for this session.") {
                  cacheAnnouncer.textContent = "Chapter available offline for this session.";
                }
                return;
              }
              const limited = info.limited ? " · storage full" : "";
              setCacheStatus(`Saving offline… ${cached}/${total}${limited}`, info.limited ? "limited" : "saving");
            };

            if (cacheApi && typeof cacheApi.open === "function") {
              try {
                sessionCache = await cacheApi.open();
                if (readerToken !== b2ReaderGeneration) {
                  sessionCache.dispose();
                  sessionCache = null;
                  return;
                }
                sessionCache.beginChapter({
                  comicId: comic.id,
                  chapterId: chapter.id,
                  version: manifestVersion,
                  pages: pages.map((page) => ({
                    index: page.index,
                    pageUrl: page.pageUrl || `/api/chapters/${encodeURIComponent(chapter.id)}/pages/${page.index}`,
                    sha256: page.sha256,
                    size: page.size,
                    contentType: page.contentType
                  })),
                  onProgress: updateCacheIndicator,
                  onUnavailable: () => {
                    const completeness = sessionCache?.getCompleteness();
                    if (completeness && !completeness.complete) {
                      setCacheStatus(`Saving offline… ${completeness.cached}/${completeness.total} · storage full`, "limited");
                    }
                  }
                });
              } catch (error) {
                console.warn("Session media cache is unavailable:", error);
                try { sessionCache?.dispose(); } catch { /* already closed */ }
                sessionCache = null;
              }
            }
            if (!sessionCache) {
              setCacheStatus("Session cache unavailable", "unavailable");
              cacheAnnouncer.textContent = "Session cache unavailable; pages will load from the network.";
            }

            const slots = [];
            const pageMediaUrl = (pageIndex) =>
              pages[pageIndex]?.pageUrl || `/api/chapters/${encodeURIComponent(chapter.id)}/pages/${pageIndex}`;
            const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

            const showPageError = (slot, pageIndex, error) => {
              if (!slot || slot.errorEl) return;
              const wrap = document.createElement("div");
              wrap.className = "reader-page-error";
              wrap.setAttribute("role", "alert");
              const message = document.createElement("p");
              if (error?.code === "IntegrityError") {
                message.textContent = `Page ${pageIndex + 1} failed its integrity check and was not saved.`;
              } else if (error?.code === "QuotaExceeded") {
                message.textContent = `Page ${pageIndex + 1} could not be saved for offline reading.`;
              } else if (error?.code === "NetworkError" || error?.code === "HttpError" || isOffline()) {
                message.textContent = isOffline()
                  ? `Page ${pageIndex + 1} is not available offline. Reconnect, then retry.`
                  : `Page ${pageIndex + 1} could not be loaded. Check your connection and retry.`;
              } else {
                message.textContent = `Page ${pageIndex + 1} could not be loaded.`;
              }
              const retry = document.createElement("button");
              retry.type = "button";
              retry.className = "reader-control";
              retry.textContent = "Retry";
              retry.addEventListener("click", () => {
                wrap.remove();
                slot.errorEl = null;
                slot.loading = false;
                if (sessionCache) {
                  slot.loading = true;
                  sessionCache.retryPage(pageIndex).then((result) => {
                    if (readerToken !== b2ReaderGeneration) return;
                    const url = result.getObjectUrl ? result.getObjectUrl() : null;
                    if (url) slot.image.src = url;
                    else slot.loading = false;
                  }).catch((retryError) => {
                    slot.loading = false;
                    if (readerToken !== b2ReaderGeneration || retryError?.code === "Aborted") return;
                    showPageError(slot, pageIndex, retryError);
                  });
                } else {
                  loadPageIntoSlot(slot, pageIndex, "visible");
                }
              });
              wrap.append(message, retry);
              slot.container.append(wrap);
              slot.errorEl = wrap;
            };

            const loadPageIntoSlot = (slot, pageIndex, priority) => {
              if (!slot || slot.loaded || slot.loading) return;
              const page = pages[pageIndex];
              if (!page) return;
              slot.loading = true;
              const img = slot.image;
              img.onload = () => {
                slot.loading = false;
                slot.loaded = true;
                slot.container.classList.add("is-loaded");
                if (slot.errorEl) { slot.errorEl.remove(); slot.errorEl = null; }
                refreshSpreadLayout();
              };
              img.onerror = () => {
                slot.loading = false;
                slot.loaded = false;
                img.removeAttribute("src");
                if (sessionCache) sessionCache.invalidatePage(pageIndex).catch(() => {});
                showPageError(slot, pageIndex, { code: "ImageError" });
              };
              img.loading = pageIndex === 0 ? "eager" : "lazy";
              img.decoding = "async";
              if (pageIndex === 0) {
                try { img.fetchPriority = "high"; } catch { /* older browsers */ }
              }
              if (!sessionCache) {
                // Existing direct image path, kept as the explicit fallback.
                img.src = pageMediaUrl(pageIndex);
                return;
              }
              sessionCache.requestPage(pageIndex, { priority }).then((result) => {
                if (readerToken !== b2ReaderGeneration) return;
                const url = result.getObjectUrl ? result.getObjectUrl() : null;
                if (url) img.src = url;
                else {
                  slot.loading = false;
                  showPageError(slot, pageIndex, { code: "CacheUnavailable" });
                }
              }).catch((error) => {
                slot.loading = false;
                if (readerToken !== b2ReaderGeneration || error?.code === "Aborted") return;
                showPageError(slot, pageIndex, error);
              });
            };

            const renderPage = (pageIndex, priority = "background") => {
              const slot = slots[pageIndex];
              const page = pages[pageIndex];
              if (!slot || !page || slot.loaded || slot.loading) return;
              loadPageIntoSlot(slot, pageIndex, priority);
            };
            chapterPagesMeta = pages;
            requestPageRender = (pageIndex, priority) => renderPage(pageIndex, priority || "visible");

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
                  renderPage(i, "visible");
                }
              });
            }, { rootMargin: "300px" });
            slots.forEach((slot) => observer.observe(slot.container));

            renderPage(0, "visible");
            // Warm the rest of the chapter in canonical order. The cache
            // promotes visible/nearby pages ahead of this background work and
            // never runs more than two fetches at once.
            if (sessionCache) sessionCache.prefetchChapter();

            window.addEventListener("online", () => {
              sessionCache?.resumeBackground();
            });

            window.addEventListener("pagehide", () => {
              controller.abort();
              observer?.disconnect();
              if (sessionCache) {
                sessionCache.dispose();
                sessionCache = null;
              }
            }, { once: true });

            document.dispatchEvent(new Event("chapterLoaded"));
          } catch (err) {
            if (readerToken !== b2ReaderGeneration || controller.signal.aborted) return;
            if (sessionCache) {
              sessionCache.dispose();
              sessionCache = null;
            }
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
        modeSelect.value = readingMode;
        spreadToggle.checked = spreadEnabled;
        applyModeChrome();

        const savedScroll = localStorage.getItem(scrollKey);
        const pixelFallback = () => {
          const y = Number.parseInt(savedScroll, 10);
          if (Number.isFinite(y)) window.scrollTo(0, y);
        };
        if (isPagedMode()) {
          // Paged modes restore the canonical index directly; hidden pages
          // cannot be positioned with scrollIntoView.
          renderPagedPage(progressState.currentIndex);
        } else if (hasSavedIndex) {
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
        if (isPagedMode()) return;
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

        // Paged modes own the horizontal keys and Space while reading; strip
        // mode keeps the pre-existing chapter-navigation behaviour below.
        if (isPagedMode() && progressState.totalPages) {
          const isSpace = e.key === " " || e.key === "Spacebar" || e.code === "Space";
          if (e.key === "ArrowRight" || e.key === "ArrowLeft" || isSpace) {
            e.preventDefault();
            if (isSpace) {
              if (!e.repeat) navigatePage(1);
            } else if (e.key === "ArrowRight") {
              navigatePage(readingMode === "paged-RTL" ? -1 : 1);
            } else {
              navigatePage(readingMode === "paged-RTL" ? 1 : -1);
            }
            return;
          }
        }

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