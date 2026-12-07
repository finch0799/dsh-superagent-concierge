// ── 聊天贴截图（Ctrl+V）与拖拽图片 / 文件附件 + 原图灯箱预览 ──
let pendingAttachments = []

function syncSendBtnState() {
  if (!sendBtn) return
  sendBtn.disabled = input.value.trim().length === 0 && pendingAttachments.length === 0
}

function renderAttachPreviewBar() {
  const bar = $('attachPreviewBar')
  if (!bar) return
  if (!pendingAttachments.length) {
    bar.innerHTML = ''
    bar.classList.remove('on')
    syncSendBtnState()
    return
  }
  bar.innerHTML = pendingAttachments.map((a, idx) => a.kind === 'image'
    ? `<div class="att-thumb" title="${esc(a.name)}">
        <img src="${esc(a.url)}" alt="${esc(a.name)}" data-lightbox-src="${esc(a.url)}" data-lightbox-name="${esc(a.name)}" />
        <button type="button" class="att-rm" data-att-rm="${idx}" title="移除">✕</button>
      </div>`
    : `<div class="quote-pill" title="${esc(a.name)}"><b>📄 附件</b><span class="q">${esc(a.name)}</span><span class="x" data-att-rm="${idx}">✕</span></div>`
  ).join('')
  bar.classList.add('on')
  syncSendBtnState()
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function uploadAttachmentFiles(fileList) {
  const files = [...(fileList || [])].filter(Boolean)
  if (!files.length) return
  for (const file of files) {
    if (pendingAttachments.length >= 4) {
      showToast('单条消息最多附带 4 个截图或文件', 'err')
      break
    }
    const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)
    const isText = !isImage && (file.type.startsWith('text/') || /\.(md|txt|json|yml|yaml|ts|tsx|js|jsx|mjs|py|rs|go|java|log|csv|sql|html|css|sh|ps1)$/i.test(file.name))
    if (!isImage && !isText) {
      showToast(`暂不支持的文件类型：${file.name}（支持 PNG/JPG/WebP/GIF 图片与常见文本文件）`, 'err')
      continue
    }
    if (isImage && file.size > 8 * 1024 * 1024) {
      showToast(`图片过大（超过 8 MB）：${file.name}`, 'err')
      continue
    }
    if (isText && file.size > 256 * 1024) {
      showToast(`文本文件超过 256 KB，请改用「上下文 → 选择文件」：${file.name}`, 'err')
      continue
    }
    try {
      const dataBase64 = await fileToBase64(file)
      const out = await autoCall('/concierge/upload', {
        name: file.name || (isImage ? `screenshot-${Date.now()}.png` : 'attachment.txt'),
        mimeType: file.type || (isImage ? 'image/png' : 'text/plain'),
        dataBase64,
      })
      if (out?.error || !out?.attachment) {
        showToast('上传附件失败：' + (out?.error || '未知错误'), 'err')
        continue
      }
      pendingAttachments.push(out.attachment)
      renderAttachPreviewBar()
      showToast(isImage ? '已附带图片：' + out.attachment.name : '已附带文件：' + out.attachment.name, 'ok')
    } catch (err) {
      showToast('上传附件失败：' + err.message, 'err')
    }
  }
}

function openImageLightbox(src, name = '') {
  const mask = $('lightboxMask')
  const img = $('lightboxImg')
  const cap = $('lightboxCap')
  if (!mask || !img) return
  img.src = src
  img.alt = name
  if (cap) cap.textContent = name
  mask.classList.add('on')
}

function closeImageLightbox() {
  const mask = $('lightboxMask')
  if (mask) mask.classList.remove('on')
}

// Ctrl+V / Cmd+V 直接粘贴截图
input.addEventListener('paste', e => {
  const items = [...(e.clipboardData?.items || [])]
  const imgFiles = items.filter(it => it.kind === 'file' && it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean)
  if (!imgFiles.length) return
  e.preventDefault()
  void uploadAttachmentFiles(imgFiles)
})

// 拖拽图片或文件到输入区
let dropDepth = 0
composer.addEventListener('dragenter', e => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return
  e.preventDefault()
  dropDepth++
  composer.classList.add('drop-over')
})
composer.addEventListener('dragover', e => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return
  e.preventDefault()
})
composer.addEventListener('dragleave', () => {
  dropDepth = Math.max(0, dropDepth - 1)
  if (dropDepth === 0) composer.classList.remove('drop-over')
})
composer.addEventListener('drop', e => {
  dropDepth = 0
  composer.classList.remove('drop-over')
  const files = e.dataTransfer?.files
  if (!files || !files.length) return
  e.preventDefault()
  void uploadAttachmentFiles(files)
})

$('attachFileBtn')?.addEventListener('click', e => {
  e.preventDefault()
  e.stopPropagation()
  if (typeof openMenu !== 'function') { $('attachFileInput')?.click(); return }
  const rect = e.currentTarget.getBoundingClientRect()
  openMenu(rect.left, Math.max(12, rect.top - 120), [
    { label: '🖼 上传图片 / 本地文件…', onClick: () => $('attachFileInput')?.click() },
    { label: '📎 从当前文件夹附带文件…', onClick: () => { if (typeof openContextWorkbench === 'function') void openContextWorkbench('files') } },
    { label: '📚 引用个人知识库…', onClick: () => { if (typeof openContextWorkbench === 'function') void openContextWorkbench('kb') } },
  ])
})
$('attachFileInput')?.addEventListener('change', e => {
  const files = e.target.files
  if (files?.length) void uploadAttachmentFiles(files)
  e.target.value = ''
})
$('attachPreviewBar')?.addEventListener('click', e => {
  const rm = e.target.closest('[data-att-rm]')
  if (rm) {
    pendingAttachments.splice(Number(rm.dataset.attRm), 1)
    renderAttachPreviewBar()
    return
  }
  const lb = e.target.closest('[data-lightbox-src]')
  if (lb) openImageLightbox(lb.dataset.lightboxSrc, lb.dataset.lightboxName || '')
})
document.addEventListener('click', e => {
  const lb = e.target.closest?.('.msg-att-thumb[data-lightbox-src]')
  if (lb) openImageLightbox(lb.dataset.lightboxSrc, lb.dataset.lightboxName || '')
})
$('lightboxMask')?.addEventListener('click', e => {
  if (e.target === $('lightboxMask') || e.target.closest('#lightboxClose')) closeImageLightbox()
})
