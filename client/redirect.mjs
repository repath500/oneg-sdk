// Fetch in workerd rejects redirect: "error" before making a request. Manual
// mode also prevents forwarding credentials and lets the caller reject the 3xx.
// Probe locally once. Never retry a failed POST to discover runtime support.
let mode
export function noRedirect() {
  if (mode === undefined) {
    try {
      mode = new Request('https://oneg.invalid/', { redirect: 'error' }).redirect === 'error' ? 'error' : 'manual'
    } catch {
      mode = 'manual'
    }
  }
  return mode
}
