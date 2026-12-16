// Both demonstrations run the same checks against local messages.
const messageChecks = (() => {
  function checkMessages(dedupe) {
    const a = { id: "A", text: "Ready?" };
    const b = { id: "B", text: "Yes" };
    const c = { id: "C", text: "Pushed!" };
    const replay = dedupe([a, { ...a }]);
    const order = dedupe([a, b, c]).map(m => m.id);
    const replies = dedupe([
      { id: "D", author: "Ben", text: "Thanks!" },
      { id: "E", author: "Luis", text: "Thanks!" },
    ]);
    return [
      {
        passed: replay.length === 1 && replay[0].id === a.id,
        detail: replay.length === 1 ? "1 copy" : replay.length + " copies",
      },
      { passed: order.join() === "A,B,C", detail: order.join(" → ") },
      { passed: replies.map(m => m.id).join() === "D,E", detail: replies.length + " of 2" },
    ];
  }

  const byText = checkMessages(all => [...new Map(all.map(m => [m.text, m])).values()]);
  const byId = checkMessages(all => [...new Map(all.map(m => [m.id, m])).values()]);

  return { byText, byId };
})();
