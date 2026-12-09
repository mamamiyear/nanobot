export function webuiPath(path: string): string {
  return `${import.meta.env.BASE_URL}${path.replace(/^\//, "")}`;
}

export function webuiEntryUrl(): URL {
  const directory = new URL(import.meta.env.BASE_URL, window.location.href);
  return directory.pathname === "/" ? directory : new URL("index.html", directory);
}
