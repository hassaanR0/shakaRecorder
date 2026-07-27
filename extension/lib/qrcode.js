/**
 * ═══════════════════════════════════════════════════════════
 * QR Code Wrapper
 * Wraps the battle-tested qrcode-generator library (by kazuhikoarase)
 * with the same API that popup.js expects.
 *
 * Usage:
 *   QRCode.renderToCanvas(canvasElement, 'https://example.com', {
 *     foreground: '#0D0D11',
 *     background: '#FFFFFF'
 *   });
 * ═══════════════════════════════════════════════════════════
 */

(function (global) {
  'use strict';

  /**
   * Render a QR code onto a canvas element.
   * Uses qrcode-generator under the hood for spec-compliant QR encoding.
   *
   * @param {HTMLCanvasElement} canvas - Target canvas
   * @param {string} text - Data to encode
   * @param {object} [options] - Rendering options
   * @param {string} [options.foreground='#0D0D11'] - Module color
   * @param {string} [options.background='#FFFFFF'] - Background color
   * @param {number} [options.margin=4] - Quiet zone in modules
   */
  function renderToCanvas(canvas, text, options = {}) {
    const {
      foreground = '#0D0D11',
      background = '#FFFFFF',
      margin = 4
    } = options;

    // Type 0 = auto-detect version
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();

    const moduleCount = qr.getModuleCount();
    const totalModules = moduleCount + margin * 2;

    // Calculate pixel size per module to fit canvas
    const canvasSize = Math.max(canvas.width, canvas.height, 256);
    const px = Math.max(1, Math.floor(canvasSize / totalModules));

    // Resize canvas to exactly fit
    canvas.width = totalModules * px;
    canvas.height = totalModules * px;

    const ctx = canvas.getContext('2d');

    // Background
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Modules
    ctx.fillStyle = foreground;
    for (let row = 0; row < moduleCount; row++) {
      for (let col = 0; col < moduleCount; col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect((col + margin) * px, (row + margin) * px, px, px);
        }
      }
    }

    return {
      size: moduleCount,
      version: 0 // auto-detected
    };
  }

  global.QRCode = { renderToCanvas };

})(typeof window !== 'undefined' ? window : globalThis);
