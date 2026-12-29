// 审片界面。帧号从 0 开始数(和 Remotion 一致)。
// 播放时看的是后台临时转出来的画面;一停下来,就换成从原片取的那一帧原尺寸画面。
(() => {
  const vscode = acquireVsCodeApi();
  const C = window.__CFG;
  const fps = C.num / C.den;
  const last = C.total - 1;
  const RATES = [0.5, 1, 1.5, 2];

  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), video = $('video'), still = $('still'), message = $('message');
  const scrub = $('scrub'), playBtn = $('play'), frameLabel = $('frame'), timeLabel = $('time');
  const ratesBox = $('rates'), muteBtn = $('mute');

  let cur = 0; // 当前帧
  let playing = false;
  let rate = 1;
  let startFrame = 0; // 这一段播放是从第几帧开始转的
  let stepDir = 1;
  let wanted = -1; // 想显示的静帧
  let shown = -1; // 已显示的静帧
  let loading = false;

  const clamp = (n) => Math.min(last, Math.max(0, Math.round(n)));
  const frameUrl = (n) => `${C.base}/frame/${C.id}?n=${n}`;
  const pad = (n) => String(n).padStart(2, '0');

  function timecode(n) {
    const whole = Math.floor(n / fps);
    const ff = Math.round(n - whole * fps);
    return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}:${pad(ff)}`;
  }

  function updateUI() {
    frameLabel.textContent = `第 ${cur} 帧`;
    timeLabel.textContent = `${timecode(cur)} / 共 ${C.total} 帧`;
    if (document.activeElement !== scrub || playing) scrub.value = String(cur);
    playBtn.textContent = playing ? '暂停' : '播放';
  }

  function showMessage(text) {
    message.textContent = text || '';
    message.hidden = !text;
  }

  // ---- 静帧:同一时间只取一张,连续拖动时只取最后停下的那一帧 ----
  function showStill(n) {
    cur = clamp(n);
    wanted = cur;
    updateUI();
    pump();
  }

  function pump() {
    if (loading || playing || wanted === shown) return;
    const n = wanted;
    loading = true;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      loading = false;
      if (!playing) {
        still.src = img.src;
        still.style.visibility = 'visible';
        shown = n;
        showMessage('');
        dropStream();
        // 顺手把下一步要看的那一帧先取好,连按方向键时不用等
        const ahead = n + stepDir;
        if (ahead >= 0 && ahead <= last) new Image().src = frameUrl(ahead);
      }
      pump();
    };
    img.onerror = () => {
      loading = false;
      if (!playing && wanted === n) showMessage(`第 ${n} 帧取不出来。原片还在原来的位置吗?`);
      else pump();
    };
    img.src = frameUrl(n);
  }

  function dropStream() {
    if (video.getAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
  }

  // ---- 播放 ----
  function onVideoFrame(_now, meta) {
    if (!playing) return;
    // 后台把画面时间戳改成了「第几帧 ÷ 帧率」,所以这里能准确换回帧号
    cur = clamp(startFrame + Math.round(meta.mediaTime * fps));
    still.style.visibility = 'hidden';
    shown = -1;
    updateUI();
    video.requestVideoFrameCallback(onVideoFrame);
  }

  function play() {
    if (playing) return;
    if (cur >= last) cur = 0;
    playing = true;
    startFrame = cur;
    showMessage('');
    video.src = `${C.base}/stream/${C.id}?n=${cur}&k=${Date.now()}`;
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
    video.requestVideoFrameCallback(onVideoFrame);
    video.play().catch((err) => {
      if (!playing) return;
      playing = false;
      showMessage(`播放不了:${err.message}`);
      showStill(cur);
    });
    updateUI();
  }

  function pause() {
    if (!playing) return;
    playing = false;
    video.pause();
    showStill(cur);
  }

  const toggle = () => (playing ? pause() : play());

  function step(delta) {
    if (playing) pause();
    stepDir = delta; // 预取同样步长的下一张,连点 +10 / +30 也不用等
    showStill(cur + delta);
  }

  video.addEventListener('ended', () => {
    if (!playing) return;
    playing = false;
    showStill(last);
  });
  video.addEventListener('error', () => {
    if (!playing) return;
    playing = false;
    const e = video.error;
    showMessage(`播放不了:${e ? e.message || `错误 ${e.code}` : '未知原因'}`);
    showStill(cur);
  });
  document.addEventListener('visibilitychange', () => document.hidden && pause());

  // ---- 控件 ----
  playBtn.addEventListener('click', toggle);
  for (const b of document.querySelectorAll('[data-step]')) {
    b.addEventListener('click', () => { step(Number(b.dataset.step)); stage.focus(); });
  }
  stage.addEventListener('click', () => { stage.focus(); toggle(); });

  scrub.addEventListener('input', () => {
    if (playing) { playing = false; video.pause(); }
    showStill(Number(scrub.value));
  });
  scrub.addEventListener('change', () => stage.focus());

  for (const r of RATES) {
    const b = document.createElement('button');
    b.textContent = `${r}×`;
    b.classList.toggle('on', r === rate);
    b.addEventListener('click', () => {
      rate = r;
      video.defaultPlaybackRate = r;
      video.playbackRate = r;
      for (const x of ratesBox.children) x.classList.toggle('on', x === b);
    });
    ratesBox.appendChild(b);
  }

  if (!C.hasAudio) muteBtn.hidden = true;
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    muteBtn.textContent = video.muted ? '声音:关' : '声音:开';
  });

  $('comment').addEventListener('click', () => { pause(); vscode.postMessage({ type: 'comment' }); });

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey) return;
    // 按住 Shift 一次走 1 秒,按住 Option 一次走 10 帧
    const jump = e.shiftKey ? Math.round(fps) : e.altKey ? 10 : 1;
    if (e.key === ' ') toggle();
    else if (e.key === 'ArrowLeft') step(-jump);
    else if (e.key === 'ArrowRight') step(jump);
    else return;
    e.preventDefault();
  });

  showStill(0);
  stage.focus();

  // ---- 自测:只在测试窗口里跑(真播一段、真停、真逐帧、真记一条),结果交回后台写成文件 ----
  if (C.selftest) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms) => {
      const t0 = performance.now();
      while (!fn()) {
        if (performance.now() - t0 > ms) return false;
        await sleep(30);
      }
      return Math.round(performance.now() - t0);
    };
    const small = (source) => {
      const c = document.createElement('canvas');
      c.width = 192; c.height = 108;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(source, 0, 0, c.width, c.height);
      return g.getImageData(0, 0, c.width, c.height).data;
    };
    const loadImage = (n) => new Promise((res, rej) => {
      const i = new Image();
      i.crossOrigin = 'anonymous';
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = frameUrl(n);
    });
    const diff = (a, b) => {
      let s = 0;
      for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      return Math.round(s / (a.length / 4));
    };

    (async () => {
      const r = { steps: [] };
      try {
        r.firstStillMs = await until(() => shown === 0, 15000);
        r.stillSize = `${still.naturalWidth}x${still.naturalHeight}`;

        const target = Math.min(100, Math.max(0, last - 120));
        showStill(target);
        r.seekStillMs = await until(() => shown === target, 15000);

        // 测试窗口里没有人点鼠标,带声音的片子不让自动播,所以自测时先静音
        video.muted = true;
        r.documentHidden = document.hidden;
        for (const speed of [1, 2]) {
          rate = speed;
          const from = cur;
          const t0 = performance.now();
          play();
          const firstFrameMs = await until(() => still.style.visibility === 'hidden', 15000);
          await sleep(2500);
          const stat = {
            speed, from, firstFrameMs,
            stillPlaying: playing, paused: video.paused, readyState: video.readyState, message: message.textContent,
            videoSize: `${video.videoWidth}x${video.videoHeight}`,
            framesDecoded: video.webkitDecodedFrameCount,
            audioBytesDecoded: video.webkitAudioDecodedByteCount,
            wallSeconds: Number(((performance.now() - t0) / 1000).toFixed(2)),
          };
          video.pause();
          await sleep(150);
          const live = small(video); // 停下那一刻播放器里的画面
          stat.pausedAt = cur;
          stat.framesAdvanced = cur - from;
          // 拿它去比前后几帧的原片画面,最像的应该正好是报出来的那一帧
          const scores = {};
          for (let d = -2; d <= 2; d++) scores[d] = diff(live, small(await loadImage(clamp(cur + d))));
          stat.diffByOffset = scores;
          stat.bestOffset = Number(Object.keys(scores).sort((a, b) => scores[a] - scores[b])[0]);
          pause();
          stat.stillAfterPauseMs = await until(() => shown === stat.pausedAt, 15000);
          r.steps.push(stat);
        }

        const before = cur;
        const t1 = performance.now();
        step(1);
        await until(() => shown === before + 1, 15000);
        r.stepForwardMs = Math.round(performance.now() - t1);
        const t2 = performance.now();
        step(1);
        await until(() => shown === before + 2, 15000);
        r.stepForwardAgainMs = Math.round(performance.now() - t2);

      } catch (err) {
        r.error = String((err && err.stack) || err);
      }
      vscode.postMessage({ type: 'selftest', data: r });
    })();
  }
})();
