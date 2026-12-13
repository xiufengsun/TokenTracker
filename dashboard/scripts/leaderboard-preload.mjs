// The public /leaderboard document already knows its initial route. Give the
// browser the same static modules the lazy import will request, without adding
// entry points, loading optional dialogs or performing a data request.
export function leaderboardModules(bundle, base) {
  if (base !== "/") return [];
  const chunks = Object.values(bundle).filter(item => item.type === "chunk");
  const page = chunks.find(chunk =>
    chunk.facadeModuleId?.replace(/\\/g, "/").endsWith("/src/pages/LeaderboardPage.jsx"),
  );
  const files = new Set();
  function visit(chunk) {
    if (!chunk || chunk.type !== "chunk" || chunk.isEntry || files.has(chunk.fileName)) return;
    if (!/^assets\/[\w.-]+\.js$/.test(chunk.fileName)) return;
    files.add(chunk.fileName);
    for (const dependency of chunk.imports) visit(bundle[dependency]);
  }
  visit(page);
  return [...files];
}

export function addLeaderboardPreloads(html, files) {
  const links = files
    .filter(file => !html.includes('href="/' + file + '"') && !html.includes('src="/' + file + '"'))
    .map(file => '<link rel="modulepreload" crossorigin href="/' + file + '">');
  if (!links.length) return html;
  return html.replace("</head>", () => links.join("\n    ") + "\n  </head>");
}
