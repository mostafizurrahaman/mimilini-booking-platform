# Server-এ `npm -v` error — ঠিক করার উপায়

**সমস্যা:** `Cannot find module '../lib/cli.js'` মানে server-এর npm-এর ভেতরের file নেই বা নষ্ট। Node ঠিক আছে (`v24.20.0`), শুধু npm ভাঙা। কেন ভাঙল তা এই output থেকে বোঝা যায় না (অর্ধেক হওয়া update একটা সাধারণ কারণ)।

নিচের command-গুলো **server-এর SSH terminal-এ** চালাবেন, আপনার computer-এ না।

## ১. শুধু npm নতুন করে বসান (Node, pm2 আর অন্য global package থাকবে)

```bash
cd ~/.nvm/versions/node/v24.20.0/lib/node_modules
```

```bash
mv npm npm.broken
```

```bash
curl -fsSL https://nodejs.org/dist/v24.20.0/node-v24.20.0-linux-$(node -p process.arch).tar.xz | tar -xJ --strip-components=3 -C . --wildcards '*/lib/node_modules/npm'
```

```bash
cd ~ && npm -v
```

Version number দেখালে ঠিক হয়ে গেছে। `npm.broken` folder-টা আপাতত রেখে দিন।

`nvm uninstall` চালাবেন না: এতে pm2-সহ সব global package মুছে যাবে।

## ২. সাথে একবার দেখে নিন

এই project-এর GitHub branch-এ আগে malware বসানো হয়েছিল (`docs/Security-Alert-Malware.md`)। npm-এর file হারানো তার প্রমাণ **না**, তবে server একবার দেখা ভালো। এই দুটো শুধু পড়ে, কিছু বদলায় না:

```bash
ps aux --sort=-%cpu | head -15
```

```bash
grep -rlE " {200,}" ~ --include=*.js --include=*.mjs --include=*.cjs --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.nvm 2>/dev/null | head
```

অচেনা process, বা দ্বিতীয় command কোনো file দেখালে (অনেক ফাঁকা জায়গার পেছনে code লুকানোর চিহ্ন), আমাকে output দিন।
