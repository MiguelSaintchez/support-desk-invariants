// Switches the mock provider mode: normal | accept_then_timeout | reject_before_accept | accept_then_delay
const mode = process.argv[2] || 'normal';
const r = await fetch((process.env.PROVIDER_URL || 'http://127.0.0.1:4301') + '/control', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode })
});
console.log(r.status, await r.text());
if (!r.ok) process.exitCode = 1;
