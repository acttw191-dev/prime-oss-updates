/* Prime OSS activation lock: full-screen until a valid personal code is entered. The server also refuses every data call while locked. */
(() => {
  const css = document.createElement('style'); css.textContent = '#gate{position:fixed;inset:0;z-index:2147483000;background:#050505;display:flex;align-items:center;justify-content:center;font-family:inherit;color:#fff}#gate .gbox{width:min(420px,88vw);text-align:center}#gate img{width:72px;height:72px;margin-bottom:18px}#gate h1{font-size:26px;margin:0 0 8px}#gate p{color:#aaa;font-size:14px;margin:0 0 20px;line-height:1.5}#gate input{width:100%;box-sizing:border-box;background:#141414;border:1px solid #333;border-radius:12px;color:#fff;font-size:20px;letter-spacing:1px;text-align:center;padding:14px;outline:none}#gate input:focus{border-color:#8b5cf6}#gate button{margin-top:14px;width:100%;background:#fff;color:#000;border:0;border-radius:999px;padding:13px;font-size:16px;font-weight:700;cursor:pointer}#gate button:disabled{opacity:.5}#gate .gerr{color:#ff6b6b;min-height:20px;margin-top:12px;font-size:14px}';
  document.head.appendChild(css);
  const show = (st) => {
    let g = document.getElementById('gate'); if (!g) { g = document.createElement('div'); g.id = 'gate'; document.body.appendChild(g); }
    const msg = { locked: ['Welcome to Prime OSS', 'Enter your personal activation code to open the app.'], revoked: ['Access removed', 'This code is no longer active. Enter a new code to continue.'], expired: ['Check your connection', 'Prime OSS needs to confirm your code online. Connect to the internet, then press Continue.'] }[st.state] || ['Prime OSS', ''];
    g.innerHTML = '<div class="gbox"><img src="logo-mark.svg" alt=""><h1>' + msg[0] + '</h1><p>' + msg[1] + '</p><input id="gcode" placeholder="Your code" autocomplete="off" spellcheck="false" maxlength="40"><button id="gbtn">Continue</button><div class="gerr" id="gerr"></div></div>';
    const inp = g.querySelector('#gcode'), btn = g.querySelector('#gbtn'), err = g.querySelector('#gerr'); setTimeout(() => inp.focus(), 50);
    const go = async () => { btn.disabled = true; err.textContent = '';
      try { if (st.state === 'expired' && !inp.value.trim()) { const s = await (await fetch('/api/gate/state')).json(); if (s.state === 'open') return location.reload(); err.textContent = 'Still cannot confirm your code. Check your internet.'; }
        else { const j = await (await fetch('/api/gate/activate', { method: 'POST', body: JSON.stringify({ code: inp.value }) })).json(); if (j.ok) return location.reload(); err.textContent = j.error || 'That did not work.'; } } catch { err.textContent = 'Something went wrong. Try again.'; }
      btn.disabled = false; };
    btn.onclick = go; inp.onkeydown = e => { if (e.key === 'Enter') go(); };
  };
  fetch('/api/gate/state').then(r => r.json()).then(st => { if (st && st.required && st.state !== 'open') show(st); }).catch(() => {});
  // while the app is open, a revoked code locks it again within a few hours (the server re-checks every 2 h)
  setInterval(() => fetch('/api/gate/state').then(r => r.json()).then(st => { if (st && st.required && st.state !== 'open' && !document.getElementById('gate')) show(st); }).catch(() => {}), 10 * 60e3);
})();
