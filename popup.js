(function () {
  'use strict';
  const labels = { queued: '等待处理', converting: '正在转换 GIF', downloading: '浏览器下载中', complete: '下载完成', failed: '处理失败', cancelled: '已取消' };
  let interacting = false, last = '';
  async function send(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.ok) throw new Error(response?.error || '无法连接扩展后台');
    return response.data;
  }
  function button(row, title, action) {
    const node = document.createElement('button'); node.textContent = title;
    node.onclick = async () => {
      interacting = true; node.disabled = true;
      try { await action(); document.getElementById('feedback').textContent = ''; }
      catch (error) { document.getElementById('feedback').textContent = error.message; }
      finally { interacting = false; node.disabled = false; last = ''; await refresh(); }
    };
    row.append(node);
  }
  const gifNames = { mosaic: '合并动图', custom: '自定义 GIF', compact: '精简 GIF（原尺寸 / 原帧时序）', source: '源视频 GIF（源帧率 / 原尺寸）', slim: '瘦身 GIF（10 fps / 480 px / 128 色）' };
  function compactionText(details) {
    if (!details.analyzed) return '取样未完成，保留全部画面';
    if (!details.repeated && !details.blackSeconds) return '保留全部画面';
    const duration = `${details.inputDuration.toFixed(1)} 秒 → ${details.outputDuration.toFixed(1)} 秒`;
    const reasons = [details.blackSeconds && '已去除片头黑幕', details.repeated && '仅保留首个循环'].filter(Boolean).join('，');
    return `${duration} · ${reasons}`;
  }
  async function refresh() {
    if (interacting) return;
    try {
      const jobs = await send({ type: 'getJobs' });
      const signature = JSON.stringify(jobs);
      if (signature === last) return;
      last = signature;
      const list = document.getElementById('jobs'); list.replaceChildren();
      if (!jobs.length) { list.textContent = '还没有媒体下载任务。'; return; }
      for (const job of jobs.slice().reverse()) {
        const format = job.format || (job.type === 'animated_gif' ? 'gif' : 'mp4');
        const row = document.createElement('div'); row.className = 'job';
        const heading = document.createElement('p'); heading.textContent = `${format === 'gif' ? (gifNames[job.gifMode] || gifNames.slim) : '视频'} · ${job.postId} · ${labels[job.status] || job.status}`;
        row.append(heading);
        if (job.output?.duration && job.status === 'complete') {
          const { width, height, frames, duration, bytes } = job.output;
          const details = document.createElement('small');
          details.textContent = width + ' × ' + height + ' · ' + frames + ' 帧 · ' + duration.toFixed(2) + ' 秒 · ' + (bytes / 1048576).toFixed(2) + ' MiB';
          row.append(details);
        }
        if (job.stage) { const stage = document.createElement('small'); stage.textContent = job.stage; row.append(stage); }
        if (job.compaction && job.status === 'complete') {
          const details = document.createElement('small');
          details.textContent = compactionText(job.compaction);
          row.append(details);
        }
        if (job.error) { const error = document.createElement('p'); error.className = 'error'; error.textContent = job.error; row.append(error); }
        if (['queued', 'converting', 'downloading'].includes(job.status)) button(row, '取消', () => send({ type: 'cancelJob', jobId: job.id }));
        else if (job.status === 'failed' || job.status === 'cancelled') {
          button(row, '重试', () => send({ type: 'retryJob', jobId: job.id }));
          if (format === 'gif' && job.url && job.gifMode !== 'mosaic') button(row, '下载原始 MP4', () => send({ type: 'retryMp4', jobId: job.id }));
        }
        if (job.status === 'complete' && job.downloadId) button(row, '在文件夹中显示', () => chrome.downloads.show(job.downloadId));
        list.append(row);
      }
    } catch (error) { document.getElementById('feedback').textContent = error.message; }
  }
  void refresh(); setInterval(refresh, 1000);
})();
