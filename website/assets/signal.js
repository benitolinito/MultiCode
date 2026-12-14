// Each dot keeps its place in the grid as a swell travels in from the edges.
(() => {
  const root = document.documentElement;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const compact = matchMedia("(max-width: 43rem)");
  const cycle = 24000;
  const tau = 2 * Math.PI;

  for (const surface of document.querySelectorAll(".signal")) {
    const ctx = surface.getContext("2d");
    if (!ctx) continue;
    const section = surface.parentElement;
    const closing = section.classList.contains("closing");
    const dots = [];
    let width, height, amplitude;
    let elapsed = 0;
    let moving = false;
    const pointer = { x: 0, y: 0, targetX: 0, targetY: 0, strength: 0, active: false };

    // Project the grid once per layout. Do not rebuild it during animation.
    function resize() {
      width = surface.clientWidth;
      height = surface.clientHeight;
      const mobile = compact.matches;
      const scale = Math.min(devicePixelRatio, 2);
      surface.width = Math.round(width * scale);
      surface.height = Math.round(height * scale);
      ctx.scale(scale, scale);

      const baseline = section.clientHeight;
      const offset = mobile ? baseline * .69 : 0;
      amplitude = baseline - offset;
      const reach = Math.min(width / 2, 940);
      const clearance = width < 1100 && !mobile ? 2.45 : 1.95;
      const rows = mobile ? 37 : 68;
      const step = mobile ? 4.5 : 5.8;
      dots.length = 0;

      for (const side of [-1, 1]) {
        const shift = side > 0 ? -1.1 : .35;
        for (let row = 0; row < rows; row++) {
          const depth = row / rows;
          const spacing = step * (1 + depth * .28);
          const radius = (.62 + depth * .88) * (mobile ? .77 : 1);
          const strength = Math.sin(Math.PI * (depth + .05) / 1.15);
          for (let dx = 0; dx < reach; dx += spacing) {
            const u = dx / reach;
            const rise = .24 + .96 * u + .132 * Math.sin(9 * u + 1.8 * shift);
            const ripple = .21 * Math.sin(7 * u + 6.3 * depth + .8 * shift);
            const y = offset + amplitude * (rise + ripple + .86 * depth);
            // Leave the headline clear and dissolve below the window.
            const fade = Math.min(1, (1 - u) * 1.65, (height - y) / (amplitude * .43),
              (y - offset) / amplitude * 1.6 - u * clearance);
            if (fade <= 0) continue;
            dots.push({
              x: side < 0 ? dx : width - dx, y, radius,
              alpha: fade * strength * (2 - fade),
              phase: 7 * u + 2.4 * depth + shift,
              depth: .55 + depth * .8,
            });
          }
        }
      }
      draw();
    }

    function draw() {
      const dark = root.dataset.theme === "dark";
      const opacity = closing ? .57 : dark ? .84 : .72;
      const phase = elapsed * tau / cycle;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = closing ? "#fff" : dark ? "#488aff" : "#155eef";
      for (const dot of dots) {
        let { x, y, radius } = dot;
        if (moving) {
          // Closer rows travel farther and grow a little as the crest passes.
          const angle = dot.phase - phase;
          const swell = Math.sin(angle) + .3 * Math.sin(angle - phase + dot.depth * 2);
          y += amplitude * .047 * dot.depth * swell;
          radius *= 1 + .08 * dot.depth * Math.cos(angle);

          if (pointer.strength > .001) {
            const dx = x - pointer.x;
            const dy = y - pointer.y;
            const falloff = 1 - (dx * dx + dy * dy) / (155 * 155);
            if (falloff > 0) {
              const push = .32 * pointer.strength * dot.depth * falloff ** 2;
              x += dx * push;
              y += dy * push;
            }
          }
        }
        ctx.globalAlpha = opacity * dot.alpha;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, tau);
        ctx.fill();
      }
    }

    new ResizeObserver(resize).observe(surface);

    let visible = false;
    let frame, previous, next;

    function animate(now) {
      frame = requestAnimationFrame(animate);
      if (now < next - 1) return;
      const dt = Math.max(0, Math.min(now - previous, 100));
      previous = now;
      elapsed = (elapsed + dt) % cycle;
      const ease = 1 - Math.exp(-dt / 110);
      const change = Number(pointer.active) - pointer.strength;
      const dx = pointer.targetX - pointer.x;
      const dy = pointer.targetY - pointer.y;
      pointer.strength += change * ease;
      pointer.x += dx * ease;
      pointer.y += dy * ease;
      // Use faster updates only while the dots are responding to the pointer.
      const responding = Math.abs(change) > .01 || dx * dx + dy * dy > 1;
      const fps = compact.matches ? 24 : responding ? 60 : 30;
      next = Math.max(now, next + 1000 / fps);
      draw();
    }

    function syncMotion() {
      moving = !reduced.matches;
      cancelAnimationFrame(frame);
      pointer.active = false;
      pointer.strength = 0;
      if (!visible || document.hidden) return;
      if (width) draw();
      if (moving) {
        previous = next = performance.now();
        frame = requestAnimationFrame(animate);
      }
    }

    // Track each wave within its canvas, including the area beside the demo.
    const main = section.closest("main");
    main.addEventListener("pointermove", event => {
      if (!visible || !moving || event.pointerType === "touch") return;
      const bounds = surface.getBoundingClientRect();
      if (event.clientY < bounds.top || event.clientY > bounds.bottom) return leave();
      pointer.targetX = event.clientX - bounds.left;
      pointer.targetY = event.clientY - bounds.top;
      if (pointer.strength < .001) {
        pointer.x = pointer.targetX;
        pointer.y = pointer.targetY;
      }
      pointer.active = true;
    });
    function leave() { pointer.active = false; }
    main.addEventListener("pointerleave", leave);
    main.addEventListener("pointercancel", leave);
    window.addEventListener("blur", leave);
    window.addEventListener("scroll", leave, { passive: true });
    new MutationObserver(draw).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      syncMotion();
    }).observe(surface);
    reduced.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncMotion);
  }
})();
