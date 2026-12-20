globalThis.randomFeedLauncher = (() => {
  const SIZE = 46;
  const DEFAULT = { edge: "right", offset: 0.72 };
  const edges = ["left", "right", "top", "bottom"];
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function normalizePosition(position) {
    if (!position || !edges.includes(position.edge) || !Number.isFinite(position.offset)) return { ...DEFAULT };
    return { edge: position.edge, offset: clamp(position.offset, 0, 1) };
  }

  function nearestEdge(x, y, width, height) {
    const distances = [x + SIZE / 2, width - x - SIZE / 2, y + SIZE / 2, height - y - SIZE / 2];
    const edge = edges[distances.indexOf(Math.min(...distances))];
    const offset = edge === "left" || edge === "right"
      ? y / Math.max(1, height - SIZE)
      : x / Math.max(1, width - SIZE);
    return normalizePosition({ edge, offset });
  }

  function mount(onOpen) {
    if (document.getElementById("random-feed-launcher")) return;
    const host = document.createElement("div");
    host.id = "random-feed-launcher";
    host.hidden = true;
    host.style.cssText = `position:fixed;width:${SIZE}px;height:${SIZE}px;z-index:2147483645;`;
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host{opacity:.28;transition:opacity .18s,transform .18s;}
      :host([data-edge="left"]){transform:translateX(-23px)}
      :host([data-edge="right"]){transform:translateX(23px)}
      :host([data-edge="top"]){transform:translateY(-23px)}
      :host([data-edge="bottom"]){transform:translateY(23px)}
      :host(:hover),:host(:focus-within),:host([data-dragging]){transform:none;opacity:1}
      :host([data-dragging]){transition:none;cursor:grabbing}
      :host([hidden]){display:none!important}
      button{width:100%;height:100%;padding:0;border:1px solid #fff6;border-radius:50%;background:#fb7299;color:#fff;cursor:pointer;touch-action:none;user-select:none;font:600 23px/1 system-ui;box-shadow:0 5px 18px #0003;}
      :host([data-dragging]) button{cursor:grabbing}
      button:hover{background:#ed5e87}
      button:focus-visible{outline:2px solid #fff;outline-offset:-4px}
      @media(prefers-reduced-motion:reduce){:host{transition:none}}
    </style><button type="button" title="历史视频随机推荐，长按拖动" aria-label="历史视频随机推荐">↻</button>`;
    const button = root.querySelector("button");
    let position = { ...DEFAULT };
    let enabled = true;
    let pointer = null;
    let holdTimer;
    let suppressClickUntil = 0;

    function updateVisibility() {
      host.hidden = !enabled || Boolean(document.fullscreenElement);
    }

    function dock() {
      host.dataset.edge = position.edge;
      delete host.dataset.dragging;
      for (const side of edges) host.style[side] = "auto";
      const vertical = position.edge === "left" || position.edge === "right";
      if (vertical) {
        host.style[position.edge] = "0px";
        host.style.top = `${Math.round(position.offset * Math.max(0, innerHeight - SIZE))}px`;
      } else {
        host.style[position.edge] = "0px";
        host.style.left = `${Math.round(position.offset * Math.max(0, innerWidth - SIZE))}px`;
      }
    }

    function move(x, y) {
      if (!pointer?.dragging) return;
      const left = clamp(x - pointer.grabX, 0, Math.max(0, innerWidth - SIZE));
      const top = clamp(y - pointer.grabY, 0, Math.max(0, innerHeight - SIZE));
      host.style.left = `${left}px`;
      host.style.top = `${top}px`;
      pointer.left = left;
      pointer.top = top;
    }

    button.addEventListener("pointerdown", event => {
      if (!event.isTrusted || event.button !== 0 || pointer) return;
      const rect = host.getBoundingClientRect();
      pointer = {
        id: event.pointerId, startX: event.clientX, startY: event.clientY,
        x: event.clientX, y: event.clientY,
        grabX: clamp(event.clientX - rect.left, 0, SIZE),
        grabY: clamp(event.clientY - rect.top, 0, SIZE),
        dragging: false, moved: false, left: rect.left, top: rect.top
      };
      button.setPointerCapture(event.pointerId);
      holdTimer = setTimeout(() => {
        if (!pointer) return;
        pointer.dragging = true;
        delete host.dataset.edge;
        host.dataset.dragging = "true";
        host.style.right = "auto";
        host.style.bottom = "auto";
        move(pointer.x, pointer.y);
      }, 320);
    });

    button.addEventListener("pointermove", event => {
      if (!event.isTrusted || pointer?.id !== event.pointerId) return;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      if (Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) > 8) pointer.moved = true;
      if (pointer.dragging) {
        event.preventDefault();
        move(pointer.x, pointer.y);
      }
    });

    function finishPointer(event, cancelled) {
      if (!event.isTrusted || pointer?.id !== event.pointerId) return;
      clearTimeout(holdTimer);
      const ended = pointer;
      pointer = null;
      if (ended.dragging || ended.moved || cancelled) suppressClickUntil = Date.now() + 400;
      if (ended.dragging && !cancelled) {
        position = nearestEdge(ended.left, ended.top, innerWidth, innerHeight);
        chrome.storage.local.set({ launcherPosition: position }).catch(() => {});
      }
      dock();
    }

    button.addEventListener("pointerup", event => finishPointer(event, false));
    button.addEventListener("pointercancel", event => finishPointer(event, true));
    button.addEventListener("lostpointercapture", event => finishPointer(event, true));
    button.addEventListener("click", event => {
      if (!event.isTrusted || Date.now() < suppressClickUntil) {
        event.preventDefault();
        return;
      }
      onOpen();
    });

    document.body.append(host);
    dock();
    chrome.storage.local.get(["launcherEnabled", "launcherPosition"]).then(settings => {
      enabled = settings.launcherEnabled !== false;
      position = normalizePosition(settings.launcherPosition);
      dock();
      updateVisibility();
    }).catch(updateVisibility);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.launcherEnabled) {
        enabled = changes.launcherEnabled.newValue !== false;
        updateVisibility();
      }
      if (changes.launcherPosition && !pointer?.dragging) {
        position = normalizePosition(changes.launcherPosition.newValue);
        dock();
      }
    });
    addEventListener("resize", () => { if (!pointer?.dragging) dock(); });
    document.addEventListener("fullscreenchange", updateVisibility);
  }

  return { mount };
})();
