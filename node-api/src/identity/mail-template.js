// Keep the shared view and outer Yii mail layout, including the indentation
// of repeated list items. The parity suite compares the rendered MIME parts.
const esc = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#039;')

export function codeTemplate({ title, greeting, body, codeLabel, expiryText, securityTitle, footer, security, code, locale, year, application }) {
  const text = [
    '', title, '================', '', greeting, '', body, '', codeLabel + ': ' + code, '', expiryText, '',
    securityTitle + ':', ...security.map(item => '- ' + item), '', '', footer, '',
    '© ' + year + ' ' + application + '. All rights reserved.', ''
  ].join('\n')
  const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <title></title>
    </head>
<body>
        <!DOCTYPE html>
<html lang="${locale}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(title)}</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.6;
            color: #333;
            max-width: 600px;
            margin: 0 auto;
            padding: 20px;
            background-color: #f5f5f5;
        }
        .container {
            background-color: #ffffff;
            border-radius: 8px;
            padding: 40px;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        .header {
            text-align: center;
            margin-bottom: 30px;
        }
        .header h1 {
            color: #2c3e50;
            margin: 0;
            font-size: 24px;
        }
        .code-box {
            background-color: #f8f9fa;
            border: 2px dashed #dee2e6;
            border-radius: 8px;
            padding: 30px;
            text-align: center;
            margin: 30px 0;
        }
        .code-label {
            font-size: 12px;
            color: #6c757d;
            margin-bottom: 8px;
            text-transform: uppercase;
        }
        .code {
            font-size: 36px;
            font-weight: bold;
            color: #007bff;
            letter-spacing: 8px;
            font-family: 'Courier New', monospace;
        }
        .info {
            color: #6c757d;
            font-size: 14px;
            margin-top: 15px;
        }
        .warning {
            background-color: #fff3cd;
            border-left: 4px solid #ffc107;
            padding: 15px;
            margin: 20px 0;
            border-radius: 4px;
        }
        .warning-title {
            margin: 0 0 8px 0;
            color: #856404;
            font-weight: bold;
            font-size: 14px;
        }
        .warning-list {
            margin: 0;
            padding-left: 18px;
            color: #856404;
            font-size: 14px;
        }
        .warning-list li {
            margin: 4px 0;
        }
        .footer {
            text-align: center;
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #dee2e6;
            color: #6c757d;
            font-size: 12px;
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${esc(title)}</h1>
        </div>

        <p>${esc(greeting)}</p>
        <p>${esc(body)}</p>

        <div class="code-box">
            <div class="code-label">${esc(codeLabel)}</div>
            <div class="code">${esc(code)}</div>
            <div class="info">${esc(expiryText)}</div>
        </div>

        <div class="warning">
            <p class="warning-title">${esc(securityTitle)}</p>
            <ul class="warning-list">
${security.map(item => '                                    <li>' + esc(item) + '</li>\n').join('')}                            </ul>
        </div>

        <div class="footer">
            <p>${esc(footer)}</p>
            <p>&copy; ${year} ${esc(application)}. All rights reserved.</p>
        </div>
    </div>
</body>
</html>
    </body>
</html>
`
  return { text, html }
}
