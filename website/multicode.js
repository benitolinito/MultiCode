const root = document.documentElement;
const themePicker = document.querySelector(".theme-picker");
const themeSelect = themePicker.querySelector("select");
const themeColor = document.querySelector('meta[name="theme-color"]');

function applyTheme(theme) {
  root.dataset.theme = theme === "light" ? "light" : "dark";
  themeSelect.value = root.dataset.theme;
  themeColor.content = getComputedStyle(root).getPropertyValue("--paper").trim();
}

applyTheme(root.dataset.theme);
themePicker.hidden = false;
themeSelect.addEventListener("change", () => {
  applyTheme(themeSelect.value);
  try { localStorage.setItem("multicode-theme", root.dataset.theme); } catch {}
});
window.addEventListener("storage", (event) => {
  if (event.key === "multicode-theme" || event.key === null) applyTheme(event.newValue);
});

const nav = document.querySelector(".nav");
const menu = nav.querySelector(".menu");
menu.hidden = false;
const menuOpen = () => menu.getAttribute("aria-expanded") === "true";
function closeMenu() {
  menu.setAttribute("aria-expanded", "false");
}

menu.addEventListener("click", () => menu.setAttribute("aria-expanded", String(!menuOpen())));
document.addEventListener("click", (event) => {
  if (!nav.contains(event.target) || event.target.closest("a")) closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menuOpen()) {
    closeMenu();
    menu.focus();
  }
});
nav.addEventListener("focusout", (event) => {
  if (!nav.contains(event.relatedTarget)) closeMenu();
});
matchMedia("(max-width: 53rem)").addEventListener("change", closeMenu);

const role = document.querySelector(".person select");
role.disabled = false;
role.addEventListener("change", () => {
  for (const item of document.querySelectorAll("[data-capability]")) {
    const allowed = role.value.split(" ").includes(item.dataset.capability);
    item.classList.toggle("restricted", !allowed);
    item.querySelector("use").setAttribute("href", allowed ? "#check" : "#minus");
    item.querySelector(".sr-only").textContent = allowed ? "Can " : "Cannot ";
  }
});

const tabs = [...document.querySelectorAll('[role="tab"]')];
const roomKeys = document.querySelector(".room-keys");
const examples = {
  "vscode-tab": ["#vscode", "#terminal", "Ben hosts in VS Code. Luis joins from the terminal."],
  "openvsx-tab": ["#cursor", "#windsurf", "Ben hosts in Cursor. Luis joins from Windsurf."],
  "cli-tab": ["#terminal", "#vscode", "Ben hosts in the terminal. Luis joins from VS Code."],
};

function showTools(tab) {
  const [host, guest, caption] = examples[tab.id];
  const hostIcon = roomKeys.querySelector(".host-tool");
  if (hostIcon.getAttribute("href") === host) return;
  hostIcon.setAttribute("href", host);
  roomKeys.querySelector(".guest-tool").setAttribute("href", guest);
  roomKeys.querySelector("figcaption").textContent = caption;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const key of roomKeys.querySelectorAll(".key")) {
    key.getAnimations().forEach(animation => animation.cancel());
    key.animate(
      [{ transform: "none" }, { transform: "translateY(7px)", offset: .35 }, { transform: "none" }],
      { duration: 300, delay: key.classList.contains("shared-key") ? 120 : 0, easing: "ease-in-out" },
    );
  }
}

function showGuide(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
  }
  showTools(selected);
}

document.querySelector(".tabs").hidden = false;
showGuide(tabs[0]);
tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => showGuide(tab));
  tab.addEventListener("keydown", (event) => {
    const next = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    showGuide(tabs[next]);
    tabs[next].focus();
  });
});

document.querySelectorAll("[data-guide]").forEach((link) => {
  link.addEventListener("click", () => showGuide(document.getElementById(link.dataset.guide + "-tab")));
});

const agents = document.getElementById("agents");
document.querySelectorAll('a[href="#agents"]').forEach((link) => {
  link.addEventListener("click", () => { agents.open = true; });
});
if (location.hash === "#agents") agents.open = true;

const copyStatus = document.getElementById("copy-status");
document.querySelectorAll(".command button").forEach((button) => {
  const code = button.previousElementSibling;
  const icon = button.querySelector("use");
  let reset;
  button.hidden = false;
  button.addEventListener("click", async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(code.textContent);
      icon.setAttribute("href", "#check");
      button.dataset.feedback = "Copied";
    } catch {
      const selection = window.getSelection();
      selection.selectAllChildren(code);
      button.dataset.feedback = "Selected. Copy manually.";
    }
    copyStatus.textContent = button.dataset.feedback;
    reset = setTimeout(() => {
      delete button.dataset.feedback;
      icon.setAttribute("href", "#copy");
      copyStatus.textContent = "";
    }, 2200);
  });
});
