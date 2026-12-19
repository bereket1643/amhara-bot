const { chromium } = require("playwright");
const fs = require("fs");

const CACHE_FILE = "answers-cache.json";
const DEFAULT_COURSES = [
  "https://digitalamhara.et/dl/course/view.php?id=2",
  "https://digitalamhara.et/dl/course/view.php?id=3",
  "https://digitalamhara.et/dl/course/view.php?id=4"
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
const cleanOpt = (s) => norm(s).replace(/^[a-z0-9][\.\)]\s+/i, "").trim();

// --- Cache Management ---
let cache = {};
try {
  if (fs.existsSync(CACHE_FILE)) {
    cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  }
} catch {
  cache = {};
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch {}
}

// --- Live Status Reporter ---
const liveStatus = {
  state: "starting",
  student: "",
  studentIndex: 0,
  totalStudents: 0,
  updatedAt: new Date().toISOString(),
  courses: {}
};

let lastPushTime = 0;
let pushInFlight = false;

async function pushLiveStatus(force = false) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return;

  const now = Date.now();
  if (!force && (pushInFlight || now - lastPushTime < 10000)) return;

  pushInFlight = true;
  lastPushTime = now;
  liveStatus.updatedAt = new Date().toISOString();

  try {
    const apiUrl = `https://api.github.com/repos/${repo}/contents/status.json`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    };

    let sha;
    const getRes = await fetch(apiUrl, { headers });
    if (getRes.ok) {
      const data = await getRes.json();
      sha = data.sha;
    }

    const content = Buffer.from(JSON.stringify(liveStatus, null, 2)).toString("base64");
    await fetch(apiUrl, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        message: "chore: update live status [skip ci]",
        content,
        ...(sha ? { sha } : {})
      })
    });
  } catch {
    // Never crash bot
  } finally {
    pushInFlight = false;
  }
}

// --- Multi-Provider AI Router (Gemini + Groq + OpenRouter) ---
const API_KEYS = (process.env.GROQ_API_KEYS || "")
  .split(/[\n,]+/)
  .map((k) => k.trim())
  .filter(Boolean);

let keyIndex = 0;

async function callProvider(key, prompt) {
  if (key.startsWith("AIza") || key.startsWith("AQ.")) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 200 }
      })
    });
    if (!res.ok) throw new Error(`Gemini ${res.status}`);
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  }

  if (key.startsWith("gsk_")) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        temperature: 0,
        max_tokens: 200,
        messages: [{ role: "user", content: prompt }]
      })
    });
    if (!res.ok) throw new Error(`Groq ${res.status}`);
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim() || "";
  }

  if (key.startsWith("sk-or-")) {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "google/gemini-2.0-flash-exp:free",
        temperature: 0,
        max_tokens: 200,
        messages: [{ role: "user", content: prompt }]
      })
    });
    if (!res.ok) throw new Error(`OpenRouter ${res.status}`);
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim() || "";
  }

  throw new Error("Unknown key format");
}

async function askAI(prompt) {
  if (API_KEYS.length === 0) throw new Error("No API keys found in GROQ_API_KEYS");

  for (let attempt = 0; attempt < API_KEYS.length * 3; attempt++) {
    const key = API_KEYS[keyIndex % API_KEYS.length];
    keyIndex++;
    try {
      const ans = await callProvider(key, prompt);
      if (ans) return ans;
    } catch (err) {
      console.log(`⚠️ API key #${((keyIndex - 1) % API_KEYS.length) + 1} failed (${err.message}), rotating...`);
      await sleep(1500);
    }
  }
  throw new Error("All API keys exhausted");
}

// --- Safe Helpers ---
async function safeGoto(page, url) {
  for (let i = 0; i < 3; i++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      return true;
    } catch (err) {
      console.log(`⚠️ ገጹን መክፈት አልተቻለም ${url} (ሙከራ ${i + 1}/3): ${err.message}`);
      await sleep(2500);
    }
  }
  return false;
}

async function safeClick(locator, timeout = 15000) {
  try {
    await locator.click({ timeout, noWaitAfter: true });
    return true;
  } catch {
    return false;
  }
}

async function scrollToBottom(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let totalHeight = 0;
      const distance = 450;
      const timer = setInterval(() => {
        const scrollHeight = document.body.scrollHeight;
        window.scrollBy(0, distance);
        totalHeight += distance;
        if (totalHeight >= scrollHeight - window.innerHeight || totalHeight > 25000) {
          clearInterval(timer);
          resolve();
        }
      }, 150);
    });
  }).catch(() => {});
  await sleep(1500);
}

async function markActivityDone(page) {
  const markBtn = page.locator('button[data-action="toggle-manual-completion"]:has-text("Mark as done"), button:has-text("Mark as done")').first();
  if (await markBtn.isVisible().catch(() => false)) {
    await safeClick(markBtn);
    await sleep(2000);
  }
}

// --- Question Solver (Supports bypassCache on retry) ---
async function solveQuestionsOnPage(page, courseTag, bypassCache = false) {
  const questions = page.locator(".que");
  const qCount = await questions.count();
  if (qCount === 0) return;

  for (let i = 0; i < qCount; i++) {
    const qEl = questions.nth(i);
    const qTextRaw = await qEl.locator(".qtext").innerText().catch(() => "");
    const qKey = norm(qTextRaw);
    if (!qKey) continue;

    // 1. RADIO (Single Choice)
    const radios = qEl.locator('input[type="radio"]');
    const radioCount = await radios.count();
    if (radioCount > 0) {
      const options = [];
      for (let r = 0; r < radioCount; r++) {
        const label = await radios.nth(r).evaluate((el) => {
          const parent = el.closest("div.r0, div.r1, .d-flex, label") || el.parentElement;
          return parent ? parent.innerText : "";
        }).catch(() => "");
        options.push({ idx: r, raw: label.trim(), clean: cleanOpt(label) });
      }

      const cacheKey = `v2_radio|${qKey}`;
      let chosenIdx = -1;

      if (!bypassCache && cache[cacheKey]) {
        chosenIdx = options.findIndex((o) => o.clean === cache[cacheKey]);
      }

      if (chosenIdx === -1) {
        const prompt = `You are an expert tutor. Answer this multiple-choice question accurately. Reply ONLY with the single option index number (0 to ${options.length - 1}).\nQuestion: ${qTextRaw}\nOptions:\n${options.map((o) => `${o.idx}: ${o.raw}`).join("\n")}`;
        const ans = await askAI(prompt).catch(() => "0");
        const m = ans.match(/\d+/);
        chosenIdx = m ? Math.min(parseInt(m[0], 10), options.length - 1) : 0;
        if (options[chosenIdx]) {
          cache[cacheKey] = options[chosenIdx].clean;
          saveCache();
        }
      }

      await safeClick(radios.nth(chosenIdx));
      continue;
    }

    // 2. CHECKBOX (Multi Choice)
    const checks = qEl.locator('input[type="checkbox"]');
    const checkCount = await checks.count();
    if (checkCount > 0) {
      const options = [];
      for (let c = 0; c < checkCount; c++) {
        const label = await checks.nth(c).evaluate((el) => {
          const parent = el.closest("div.r0, div.r1, .d-flex, label") || el.parentElement;
          return parent ? parent.innerText : "";
        }).catch(() => "");
        options.push({ idx: c, raw: label.trim(), clean: cleanOpt(label) });
      }

      const cacheKey = `v2_check|${qKey}`;
      let chosenIndices = [];

      if (!bypassCache && Array.isArray(cache[cacheKey])) {
        chosenIndices = options.filter((o) => cache[cacheKey].includes(o.clean)).map((o) => o.idx);
      }

      if (chosenIndices.length === 0) {
        const prompt = `Select all correct option numbers (comma-separated, e.g. 0,2). Reply ONLY with numbers.\nQuestion: ${qTextRaw}\nOptions:\n${options.map((o) => `${o.idx}: ${o.raw}`).join("\n")}`;
        const ans = await askAI(prompt).catch(() => "0");
        chosenIndices = (ans.match(/\d+/g) || ["0"])
          .map((n) => parseInt(n, 10))
          .filter((n) => n >= 0 && n < options.length);
        if (chosenIndices.length > 0) {
          cache[cacheKey] = chosenIndices.map((idx) => options[idx].clean);
          saveCache();
        }
      }

      for (const idx of chosenIndices) {
        const isChecked = await checks.nth(idx).isChecked().catch(() => false);
        if (!isChecked) await safeClick(checks.nth(idx));
      }
      continue;
    }

    // 3. SELECT / MATCHING DROPDOWNS
    const selects = qEl.locator("select");
    const selectCount = await selects.count();
    if (selectCount > 0) {
      for (let s = 0; s < selectCount; s++) {
        const sel = selects.nth(s);
        const rowText = await sel.evaluate((el) => {
          const tr = el.closest("tr") || el.parentElement;
          return tr ? tr.innerText : "";
        }).catch(() => `row_${s}`);

        const opts = await sel.locator("option").evaluateAll((els) =>
          els.map((e) => ({ val: e.value, text: e.textContent.trim(), clean: e.textContent.trim().toLowerCase() }))
        );
        const validOpts = opts.filter((o) => o.val && !o.clean.includes("choose"));
        if (validOpts.length === 0) continue;

        const cacheKey = `v2_select|${qKey}|${norm(rowText).slice(0, 120)}`;
        let targetVal = "";

        if (!bypassCache && cache[cacheKey]) {
          const found = validOpts.find((o) => o.clean === cache[cacheKey]);
          if (found) targetVal = found.val;
        }

        if (!targetVal) {
          const prompt = `Match the correct option index (0 to ${validOpts.length - 1}). Reply ONLY with the number.\nQuestion: ${qTextRaw}\nItem: ${rowText}\nOptions:\n${validOpts.map((o, idx) => `${idx}: ${o.text}`).join("\n")}`;
          const ans = await askAI(prompt).catch(() => "0");
          const m = ans.match(/\d+/);
          const pick = m ? Math.min(parseInt(m[0], 10), validOpts.length - 1) : 0;
          targetVal = validOpts[pick].val;
          cache[cacheKey] = validOpts[pick].clean;
          saveCache();
        }

        await sel.selectOption(targetVal).catch(() => {});
      }
      continue;
    }

    // 4. SHORT ANSWER TEXT INPUT
    const textInput = qEl.locator('input[type="text"], textarea').first();
    if ((await textInput.count()) > 0) {
      const cacheKey = `v2_text|${qKey}`;
      let answerText = !bypassCache ? cache[cacheKey] : null;
      if (!answerText) {
        const prompt = `Give a very short, exact answer (1 to 4 words max) for this question:\n${qTextRaw}`;
        answerText = (await askAI(prompt).catch(() => "yes")).replace(/["'\n]/g, "").trim();
        cache[cacheKey] = answerText;
        saveCache();
      }
      await textInput.fill(answerText).catch(() => {});
    }
  }
  console.log(`📝 [${courseTag}] Solved ${qCount} question(s)`);
}

// --- Quiz Handler (Aims for >= 70%, Retries up to 3x without bad cache) ---
async function handleQuiz(page, quizUrl, courseTag) {
  for (let attemptNum = 1; attemptNum <= 3; attemptNum++) {
    if (!(await safeGoto(page, quizUrl))) return false;
    await sleep(1500);

    const bodyText = await page.locator("body").innerText().catch(() => "");
    const gradeMatch = bodyText.match(/(?:Highest grade|Final grade|Grade):\s*([\d.]+)\s*\/\s*([\d.]+)/i);
    if (gradeMatch) {
      const score = parseFloat(gradeMatch[1]);
      const max = parseFloat(gradeMatch[2]);
      if (max > 0 && score / max >= 0.7) {
        console.log(`✅ [${courseTag}] Quiz passed (${score}/${max})`);
        return true;
      }
      console.log(`🔄 [${courseTag}] Score low (${score}/${max}), retrying fresh (Attempt ${attemptNum}/3)...`);
    }

    const startBtn = page.locator(
      'button:has-text("Attempt quiz"), button:has-text("Continue your attempt"), button:has-text("Continue the last attempt"), button:has-text("Re-attempt quiz"), input[value*="Attempt"], input[value*="Continue"]'
    ).first();

    if ((await startBtn.count()) === 0) return true;

    await safeClick(startBtn);
    await sleep(1500);

    const confirmStart = page.locator('.modal-dialog button:has-text("Start attempt"), input#id_submitbutton, input[value="Start attempt"]').first();
    if (await confirmStart.isVisible().catch(() => false)) {
      await safeClick(confirmStart);
    }

    await page.waitForURL((u) => u.toString().includes("attempt.php") || u.toString().includes("summary.php"), { timeout: 45000 }).catch(() => {});
    await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});

    const bypassCache = attemptNum > 1;

    for (let step = 0; step < 60; step++) {
      const url = page.url();
      if (url.includes("attempt.php")) {
        await scrollToBottom(page);
        await solveQuestionsOnPage(page, courseTag, bypassCache);
        await sleep(500);

        const nextBtn = page.locator('input[name="next"], button:has-text("Next page"), button:has-text("Finish attempt")').first();
        if ((await nextBtn.count()) === 0) break;

        const prevUrl = page.url();
        await safeClick(nextBtn);
        await page.waitForURL((u) => u.toString() !== prevUrl, { timeout: 45000 }).catch(() => {});
        await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
        await sleep(1500);
      } else if (url.includes("summary.php")) {
        const submitBtn = page.locator('button:has-text("Submit all and finish")').first();
        if ((await submitBtn.count()) > 0) {
          await safeClick(submitBtn);
          await sleep(1500);

          const modalBtn = page.locator('.modal-dialog button:has-text("Submit all and finish"), .modal-footer button:has-text("Submit all and finish")').last();
          if (await modalBtn.isVisible({ timeout: 8000 }).catch(() => false)) {
            await safeClick(modalBtn, 20000);
            await page.waitForURL((u) => !u.toString().includes("summary.php"), { timeout: 45000 }).catch(() => {});
            await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});
            await sleep(2000);
            console.log(`✅ [${courseTag}] Quiz submitted!`);
          }
        }
        break;
      } else {
        break;
      }
    }
  }
  return true;
}

// --- Reload-Based Course Worker (Unlocks Every Lock Step by Step) ---
async function processCourse(context, courseUrl) {
  const idMatch = courseUrl.match(/id=(\d+)/);
  const courseId = idMatch ? idMatch[1] : courseUrl;
  const courseName = courseId === "2" ? "Course 1" : courseId === "3" ? "Course 2" : courseId === "4" ? "Course 3" : `Course ${courseId}`;

  liveStatus.courses[courseName] = { done: 0, total: 0, percent: 0, state: "opening" };
  await pushLiveStatus();

  const page = await context.newPage();
  await page.route("**/*", (route) => {
    if (["image", "media", "font"].includes(route.request().resourceType())) return route.abort();
    return route.continue();
  });

  try {
    const processed = new Set();

    for (let round = 0; round < 350; round++) {
      if (!(await safeGoto(page, courseUrl))) {
        liveStatus.courses[courseName].state = "error";
        return;
      }
      await sleep(1500);

      const activities = await page.evaluate(() => {
        const items = [];
        const seen = new Set();
        document.querySelectorAll('a[href*="/mod/"]').forEach((a) => {
          const href = a.href;
          if (!href || seen.has(href)) return;
          if (!/\/mod\/(page|quiz|lesson|resource|url|book|hvp|h5pactivity)\/view\.php/.test(href)) return;

          const container = a.closest("li.activity, .activity-item");
          const text = container ? container.innerText : "";
          const isDone = /\bDone\b/.test(text);
          const isLocked = /Not available unless|Restricted/i.test(text);
          const isQuiz = href.includes("/mod/quiz/");

          seen.add(href);
          items.push({ href, isDone, isLocked, isQuiz });
        });
        return items;
      });

      const total = activities.length;
      if (total === 0) {
        console.log(`⚠️ [${courseName}] No activities found (check enrolment).`);
        liveStatus.courses[courseName] = { done: 0, total: 0, percent: 0, state: "error" };
        await pushLiveStatus(true);
        return;
      }

      const doneCount = activities.filter((a) => a.isDone).length;
      const percent = Math.round((doneCount / total) * 100);

      liveStatus.courses[courseName] = { done: doneCount, total, percent, state: "running" };
      console.log(`[${courseName}] ${percent}% (${doneCount}/${total} Done)`);
      await pushLiveStatus();

      const nextAct = activities.find((a) => !a.isDone && !a.isLocked && !processed.has(a.href));
      if (!nextAct) {
        console.log(`✅ [${courseName}] All unlocked activities completed!`);
        break;
      }

      processed.add(nextAct.href);

      if (nextAct.isQuiz) {
        await handleQuiz(page, nextAct.href, courseName);
      } else {
        if (await safeGoto(page, nextAct.href)) {
          await sleep(1200);
          await scrollToBottom(page);
          await markActivityDone(page);
        }
      }
    }

    liveStatus.courses[courseName].state = "completed";
    liveStatus.courses[courseName].percent = 100;
    await pushLiveStatus(true);
  } catch (err) {
    console.log(`❌ [${courseName}] Error: ${err.message}`);
    liveStatus.courses[courseName].state = "error";
    await pushLiveStatus(true);
  } finally {
    await page.close().catch(() => {});
  }
}

// --- Student Runner (Sequential Courses to Prevent 429 & Server Overload) ---
async function runForStudent(browser, student, courseUrls) {
  const context = await browser.newContext();
  const loginPage = await context.newPage();

  await loginPage.route("**/*", (route) => {
    if (["image", "media", "font"].includes(route.request().resourceType())) {
      return route.abort();
    }
    return route.continue();
  });

  try {
    console.log(`\n🔐 Logging in as ${student.user}...`);
    await safeGoto(loginPage, "https://digitalamhara.et/dl/login/index.php");
    await loginPage.fill("#username", student.user);
    await loginPage.fill("#password", student.pass);

    await loginPage.locator("#loginbtn").click({ timeout: 20000, noWaitAfter: true });

    await loginPage
      .waitForURL((url) => !url.toString().includes("login/index.php"), { timeout: 60000 })
      .catch(() => {});
    await loginPage.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => {});

    if (loginPage.url().includes("login/index.php")) {
      const errMsg = await loginPage
        .locator(".alert-danger, #loginerrormessage")
        .first()
        .innerText()
        .catch(() => "Slow server or wrong credentials");
      console.log(`❌ Login failed for ${student.user}: ${errMsg.trim()}`);
      return;
    }

    console.log(`✅ Logged in as ${student.user}! Starting ${courseUrls.length} course(s) one by one...`);
    await loginPage.close();

    // Run courses ONE BY ONE so server & API keys never overload
    for (const url of courseUrls) {
      await processCourse(context, url);
    }
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const rawStudents = (process.env.STUDENTS || "").trim();
  const students = rawStudents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(":"))
    .map((line) => {
      const idx = line.indexOf(":");
      return { user: line.slice(0, idx).trim(), pass: line.slice(idx + 1).trim() };
    });

  if (students.length === 0) {
    console.log("No students provided.");
    return;
  }

  const rawCourses = (process.env.COURSE_URLS || "").trim();
  const courseUrls = rawCourses
    ? rawCourses.split(/[\n,]+/).map((u) => u.trim()).filter(Boolean)
    : DEFAULT_COURSES;

  liveStatus.totalStudents = students.length;
  const browser = await chromium.launch({ headless: true });

  try {
    for (let i = 0; i < students.length; i++) {
      liveStatus.state = "running";
      liveStatus.student = students[i].user;
      liveStatus.studentIndex = i + 1;
      liveStatus.courses = {};
      await pushLiveStatus(true);

      await runForStudent(browser, students[i], courseUrls);
    }
    liveStatus.state = "completed";
    await pushLiveStatus(true);
  } finally {
    await browser.close();
    saveCache();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
