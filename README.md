# CodeAlpha Project Management Tool

A collaborative Trello-style project manager built with Express, SQLite, EJS, and Socket.IO.

## Features

- Register and log in with hashed passwords and persistent sessions
- Create project boards and add members by username
- Create and assign task cards, set due dates and priorities, and move cards across workflow columns
- Discuss work inside task cards
- In-app notifications for assignments and comments
- Socket.IO board updates when cards or comments change
- Responsive board interface with search and filters

## Run locally

1. Install Node.js 18 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and set `SESSION_SECRET` to a long random value. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`.
4. Run `npm start` (or `npm run dev`).
5. Open `http://localhost:3000` and create an account.

SQLite database and session data are initialized in `data/` automatically.
