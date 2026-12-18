// Mihomo pushes bytes per second. Keep slow transfers visible and cap large bursts.
export function amplitude(up, down) {
  return (
    0.62 + 0.62 * Math.min(1, Math.log1p((up + down) / 16384) / Math.log(1025))
  );
}
function rate(bytes) {
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  const value = bytes / 1024 ** unit;
  return (
    value.toFixed(unit && value < 100 ? 1 : 0) +
    " " +
    ["B", "KB", "MB", "GB"][unit] +
    "/s"
  );
}

export function trafficMeter(core) {
  let stream, timer, target, latest;
  function render() {
    if (!target) return;
    target.style.setProperty(
      "--amplitude",
      latest ? amplitude(latest.up, latest.down).toFixed(3) : "0.62",
    );
    for (const key of ["down", "up"])
      document.getElementById(key).textContent = latest
        ? rate(latest[key])
        : "—";
  }
  function stop() {
    clearTimeout(timer);
    const old = stream;
    stream = latest = null;
    old
      ?.then((id) =>
        core.invoke("plugin:mihomo|ws_disconnect", { id, forceTimeout: 1000 }),
      )
      .catch(() => {});
  }
  function start() {
    if (!core?.Channel) return;
    function retry() {
      if (stream !== subscription) return;
      stop();
      render();
      timer = setTimeout(start, 5000);
    }
    const onMessage = new core.Channel((sample) => {
      if (stream !== subscription) return;
      if (
        ![sample?.up, sample?.down].every((n) => Number.isFinite(n) && n >= 0)
      )
        return retry();
      clearTimeout(timer);
      timer = setTimeout(retry, 6000);
      latest = sample;
      render();
    });
    const subscription = Promise.resolve().then(() =>
      core.invoke("plugin:mihomo|ws_traffic", { onMessage }),
    );
    stream = subscription;
    timer = setTimeout(retry, 6000);
    subscription.catch(retry);
  }
  return (hero) => {
    const active = !!target;
    target = hero;
    if (!target) return stop();
    if (!active) start();
    render();
  };
}
