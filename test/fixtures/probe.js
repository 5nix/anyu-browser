// Collects what a page (or worker) can see. Shared by the window, workers and service worker.
async function collect() {
  const nav = self.navigator;
  const out = {
    userAgent: nav.userAgent,
    languages: [...nav.languages],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    intlLocale: Intl.DateTimeFormat().resolvedOptions().locale,
    webdriver: nav.webdriver,
  };
  if (nav.userAgentData) {
    out.uaData = {
      brands: nav.userAgentData.brands,
      mobile: nav.userAgentData.mobile,
      platform: nav.userAgentData.platform,
      high: await nav.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64', 'formFactors']),
    };
  }
  return out;
}
