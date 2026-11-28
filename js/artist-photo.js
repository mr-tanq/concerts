export function setArtistPhoto(node, url) {
  node.classList.add("is-empty");
  if (!url) return;
  const probe = new Image();
  probe.onload = () => {
    node.style.backgroundImage = `url("${String(url).replace(/"/g, "%22")}")`;
    node.classList.remove("is-empty");
  };
  probe.src = url;
}
