# Hisaab: bill splitter

A complete bill-splitting website in plain HTML, CSS and JavaScript. No framework, no build step, no server, no sign-up.

## Files

| File         | What it does                                                    |
|--------------|-----------------------------------------------------------------|
| `index.html` | Page skeleton (header, main area, button, modal container)      |
| `style.css`  | All design: colours, light/dark theme, mobile layout            |
| `app.js`     | All logic: groups, split maths, settle-up, insights, export     |

## Run it locally

**Option 1: just open it.** Double-click `index.html`. It opens in your browser and works fully.

**Option 2: local server (recommended while developing).**
```bash
cd hisaab
python -m http.server 8000      # or: python3 -m http.server 8000
# open http://localhost:8000
```
Or with Node: `npx serve .`
Or in VS Code: install the "Live Server" extension, right-click `index.html`, and choose **Open with Live Server** (it auto-reloads when you save).

## Features

- Multiple groups (trip, flat, office), each with its own currency
- Six split modes: equal, exact amounts, percentages, shares/ratio, adjustment (+/−), itemized receipt
- Itemized bills with tax/GST %, service charge %, discount and tip, shared in proportion
- One payer or multiple payers per bill
- Payments and loans between people
- Balances, plus a settle-up plan with "simplify debts" (fewest payments) or direct mode
- UPI pay links (INR) and WhatsApp/copy summary
- Foreign-currency converter per bill
- Insights: by category, person, month, top expenses
- Search and filters, edit, delete with undo
- JSON backup and import, CSV export for Excel
- Light, dark and auto theme; fully responsive

Data is stored in the browser's localStorage, so it stays on that device and that browser.
