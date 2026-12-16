const filter = document.getElementById("filter");
const links = Array.from(document.querySelectorAll("#directory a"));
filter.parentElement.hidden = false;
filter.addEventListener("input", () => {
  const query = filter.value.trim().toLowerCase();
  let count = 0;
  for (const link of links) {
    link.hidden = !link.textContent.toLowerCase().includes(query);
    if (!link.hidden) count++;
  }
  document.getElementById("matches").textContent = !query ? "" : count
    ? count + (count === 1 ? " guide" : " guides")
    : "No matching guides. Try a different word.";
});
