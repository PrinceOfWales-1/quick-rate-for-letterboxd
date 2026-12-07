// Quick Rate for Letterboxd — toolbar button.
// Click on a letterboxd.com tab: toggle the deck there.
// Click anywhere else: open Letterboxd in a new tab with the deck showing.
const api = globalThis.browser ?? globalThis.chrome;
const START_URL = 'https://letterboxd.com/films/popular/#quickrate';

api.action.onClicked.addListener(async (tab) => {
  if (tab && tab.id != null && /^https:\/\/letterboxd\.com\//.test(tab.url || '')) {
    try {
      await api.tabs.sendMessage(tab.id, { type: 'quickrate-toggle' });
      return;
    } catch (e) {
      // Tab was open before the extension was installed, so no content script yet.
    }
  }
  await api.tabs.create({ url: START_URL });
});
