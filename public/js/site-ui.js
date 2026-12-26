/* Shared by the public page (/s/<server>) and the dashboard. No dependencies. */
(function (g) {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const num = (n) => Number(n || 0).toLocaleString("en-US");
  const url = (u) => `url('${String(u || "").replace(/['"\\\r\n()]/g, (m) => "%" + m.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"))}')`;
  const CROWN_GOLD = "/assets/crown-gold.png", CROWN_SILVER = "/assets/crown-silver.png";

  /* ---------- podium: 3 columns (2 - 1 - 3) and ranks 4-7 stacked underneath ---------- */
  function podium(root, top) {
    top = top || [];
    const col = (u, place) => {
      if (!u) return `<div class="pcol p${place} ghost"><div class="who"><div class="pav"></div><b class="pn">-</b></div><div class="bar"><span>${place}</span></div></div>`;
      return `<div class="pcol p${place}"><div class="who">${place === 1 ? `<span class="crown" style="--crown:url(${CROWN_GOLD})"></span>` : ""}<div class="pav"><img src="${esc(u.avatar)}" alt="" loading="lazy"></div><b class="pn" title="${esc(u.name)}">${esc(u.name)}</b><small>LV ${u.level} · ${num(u.xp)} XP</small></div><div class="bar"><span>${place}</span></div></div>`;
    };
    const max = Math.max(1, top[0]?.xp || 1);
    const row = (u, i) => `<li style="--w:${Math.max(6, Math.round((u.xp / max) * 100))}%;--d:${i * 110}ms"><span class="rk">${u.rank}</span><img src="${esc(u.avatar)}" alt="" loading="lazy"><div class="rm"><b>${esc(u.name)}</b><small>${num(u.xp)} XP · ${num(u.messages)} tin nhắn</small></div><span class="lv">LV ${u.level}</span></li>`;
    if (!top.length) { root.innerHTML = '<div class="empty">Chưa có ai có XP. Hãy bắt đầu trò chuyện!</div>'; return; }
    root.innerHTML = `<div class="podium">${col(top[1], 2)}${col(top[0], 1)}${col(top[2], 3)}</div><ol class="rest">${top.slice(3, 7).map(row).join("")}</ol>`;
  }

  /* ---------- information: 4 slanted frames; picking one pulls the picture out in the middle ---------- */
  let geoP = null;
  const loadGeo = () => (geoP ??= fetch("/assets/info-panels.json").then((r) => r.json()));
  function infoStage(root, panels, geo) {
    const polys = geo.panels;
    root.innerHTML = `<div class="stage" style="aspect-ratio:${geo.aspect}">${polys.map((poly, i) => {
      const p = panels[i] || {};
      const xs = poly.map((q) => q[0]), ys = poly.map((q) => q[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      return `<div class="pnl ${p.image ? "" : "empty-panel"}" data-i="${i}" tabindex="0" role="button" aria-label="${esc(p.title || "Khung " + (i + 1))}" style="clip-path:polygon(${poly.map((q) => q[0] + "% " + q[1] + "%").join(",")})"><div class="pimg" style="left:${x0}%;top:${y0}%;width:${x1 - x0}%;height:${y1 - y0}%;${p.image ? "background-image:" + url(p.image) : ""}"></div>${p.title ? (() => { const BR = poly[2] || poly[0], BL = poly[3] || poly[0]; const w = Math.max(10, Math.abs(BR[0] - BL[0]) * 0.9), cx = (BR[0] + BL[0]) / 2, by = (BR[1] + BL[1]) / 2; return `<div class="plabel" style="left:${(cx - w / 2).toFixed(2)}%;width:${w.toFixed(2)}%;top:${(by - 9).toFixed(2)}%">${esc(p.title)}</div>`; })() : ""}</div>`;
    }).join("")}<svg class="outline" viewBox="0 0 100 100" preserveAspectRatio="none">${polys.map((poly) => `<polygon points="${poly.map((q) => q.join(",")).join(" ")}"/>`).join("")}</svg></div><p class="hint">Chọn một khung ảnh</p>`;
    const stage = root.querySelector(".stage");
    root.querySelectorAll(".pnl").forEach((el) => {
      const open = () => pull(el, panels[+el.dataset.i] || {}, stage);
      el.onclick = open;
      el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
    });
  }
  function pull(panelEl, p, stage) {
    const from = panelEl.querySelector(".pimg").getBoundingClientRect();
    const lb = document.createElement("div");
    lb.className = "su-lb su";
    const fig = document.createElement("figure");
    let el;
    if (p.image) { el = new Image(); el.className = "lbimg"; el.alt = p.title || ""; el.src = p.image; } else { el = document.createElement("div"); el.className = "ph"; }
    const cap = document.createElement("figcaption");
    cap.innerHTML = `${p.title ? `<b>${esc(p.title)}</b>` : ""}${p.text ? `<p>${esc(p.text)}</p>` : ""}`;
    fig.append(el, cap); lb.append(fig); document.body.append(lb);
    stage.classList.add("dim");
    let closing = false;
    const close = () => {
      if (closing) return; closing = true;
      lb.classList.remove("on");
      const to = el.getBoundingClientRect();
      const a = el.animate([{ transform: "none", opacity: 1 }, { transform: `translate(${from.left + from.width / 2 - (to.left + to.width / 2)}px,${from.top + from.height / 2 - (to.top + to.height / 2)}px) scale(${from.width / to.width},${from.height / to.height}) rotate(-4deg)`, opacity: 0 }], { duration: 380, easing: "cubic-bezier(.5,0,.8,.4)", fill: "forwards" });
      stage.classList.remove("dim");
      const done = () => { lb.remove(); document.removeEventListener("keydown", onKey); };
      a.onfinish = done; setTimeout(done, 500);
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    lb.onclick = close;
    const run = () => requestAnimationFrame(() => {
      lb.classList.add("on");
      const to = el.getBoundingClientRect();
      el.animate([
        { transform: `translate(${from.left + from.width / 2 - (to.left + to.width / 2)}px,${from.top + from.height / 2 - (to.top + to.height / 2)}px) scale(${from.width / to.width},${from.height / to.height}) rotate(-6deg)`, opacity: .35, filter: "brightness(1.5)" },
        { transform: "translate(0,-14px) scale(1.04) rotate(1.4deg)", opacity: 1, filter: "none", offset: .72 },
        { transform: "none", opacity: 1, filter: "none" },
      ], { duration: 680, easing: "cubic-bezier(.2,.8,.2,1)", fill: "both" });
    });
    if (!p.image || el.complete) run(); else { el.onload = run; el.onerror = run; }
  }

  /* ---------- staff: 4 photo frames (1 top, 2 sides, 1 bottom), a frame stretches open when picked ---------- */
  function titleHtml(t) {
    t = t || {};
    const text = t.text || "Staff";
    const anim = t.anim || "none";
    const style = `--size:${t.size || 44}px;--sp:${t.spacing ?? 0.1}em;--c1:${t.color || "#fff"};--c2:${t.color2 || t.color || "#fff"};--c3:${t.color3 || t.color2 || t.color || "#fff"};--glow:${t.glow || "transparent"};--speed:${t.speed || 6}s;font-weight:${t.weight || 300}`;
    const letters = anim === "wave" || anim === "float" ? [...text].map((c, i) => `<span style="--i:${i}">${c === " " ? "&nbsp;" : esc(c)}</span>`).join("") : esc(text);
    return `<h2 class="stitle f-${t.font || "head"} an-${anim}${t.color2 ? " grad" : ""}" data-text="${esc(text)}" style="${style}">${letters}</h2>`;
  }
  function frame(u, i) {
    return `<article class="sf pos${i}${i === 3 ? "" : " nameless"}" style="--n:${i}" tabindex="0" role="button" aria-expanded="false">${i === 0 ? `<span class="crown" style="--crown:url(${CROWN_SILVER})"></span>` : ""}<div class="sf-frame"><div class="sf-banner" style="${u.banner ? "background-image:" + url(u.banner) : ""}"></div><div class="sf-photo"><img src="${esc(u.avatar)}" alt="" loading="lazy">${u.role ? `<span class="sf-role">${esc(u.role)}</span>` : ""}</div><div class="sf-plate">${esc(u.name)}</div><div class="sf-more"><div>${u.role ? `<span class="rl">${esc(u.role)}</span>` : ""}${u.info ? `<p>${esc(u.info)}</p>` : ""}</div></div></div></article>`;
  }
  function staff(root, title, members) {
    members = members || [];
    if (!members.some(Boolean)) { root.innerHTML = '<div class="empty">Chưa có thành viên staff nào được thiết lập.</div>'; return; }
    root.innerHTML = `${titleHtml(title)}<div class="diamond">${[0, 1, 2, 3].map((i) => (members[i] ? frame(members[i], i) : "")).join("")}</div>`;
    root.querySelectorAll(".sf").forEach((el) => {
      const toggle = () => {
        const wasOpen = el.classList.contains("open");
        root.querySelectorAll(".sf.open").forEach((x) => { x.classList.remove("open"); x.setAttribute("aria-expanded", "false"); });
        if (!wasOpen) { el.classList.add("open"); el.setAttribute("aria-expanded", "true"); }
      };
      el.onclick = toggle;
      el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } };
    });
  }

  g.SiteUI = { podium, infoStage, staff, titleHtml, loadGeo, esc, url };
})(window);
