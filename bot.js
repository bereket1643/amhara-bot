const { chromium } = require("playwright");
const fs = require("fs");

const STUDENTS = (process.env.STUDENTS || "")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.includes(":"))
  .map((line) => {
    const idx = line.indexOf(":");
    return { user: line.slice(0, idx).trim(), pass: line.slice(idx + 1).trim() };
  });

const API_KEYS = (process.env.GROQ_API_KEYS || "")
  .split(/[\n,\s]+/)
  .map((k) => k.trim())
  .filter((k) => k.length > 10);

const COURSE_URLS = [
  "https://digitalamhara.et/dl/course/view.php?id=2",
  "https://digitalamhara.et/dl/course/view.php?id=3",
  "https://digitalamhara.et/dl/course/view.php?id=4"
];

const CACHE_FILE = "answers-cache.json";
let answerCache = fs.existsSync(CACHE_FILE)
  ? JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"))
  : {};

let currentKeyIdx = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function saveCache() {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(answerCache, null, 2));
}

async function askAI(cacheKey, prompt) {
  if (answerCache[cacheKey]) {
    console.log("  [CACHE HIT] Used saved answer (0 API calls)");
    return answerCache[cacheKey];
  }

  // Up to 5 full rounds across all keys so it NEVER skips on temporary rate limits
  for (let attempt = 1; attempt <= 5; attempt++) {
    for (let k = 0; k < API_KEYS.length; k++) {
      const apiKey = API_KEYS[(currentKeyIdx + k) % API_KEYS.length];

      try {
        // 1. Google AI Studio / Gemini Keys (AIza...)
        if (apiKey.startsWith("AIza")) {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0 }
              })
            }
          );
          const data = await res.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (res.ok && text) {
            currentKeyIdx = (currentKeyIdx + k + 1) % API_KEYS.length;
            answerCache[cacheKey] = text;
            saveCache();
            return text;
          }
        }
        // 2. Groq Keys (gsk_...)
        else if (apiKey.startsWith("gsk_")) {
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: "llama-3.3-70b-versatile",
              temperature: 0,
              messages: [
                {
                  role: "system",
                  content: "You are an expert exam solver. Always choose the 100% factually correct answer. Follow the requested output format strictly."
                },
                { role: "user", content: prompt }
              ]
            })
          });
          const data = await res.json();
          const text = data.choices?.[0]?.message?.content?.trim();
          if (res.ok && text) {
            currentKeyIdx = (currentKeyIdx + k + 1) % API_KEYS.length;
            answerCache[cacheKey] = text;
            saveCache();
            return text;
          }
        }
        // 3. OpenRouter Keys (sk-or-...)
        else if (apiKey.startsWith("sk-or-")) {
          const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: "openrouter/free",
              temperature: 0,
              messages: [{ role: "user", content: prompt }]
            })
          });
          const data = await res.json();
          const text = data.choices?.[0]?.message?.content?.trim();
          if (res.ok && text) {
            currentKeyIdx = (currentKeyIdx + k + 1) % API_KEYS.length;
            answerCache[cacheKey] = text;
            saveCache();
            return text;
          }
        }
      } catch (e) {
        console.log(`  [API Error] ${e.message}`);
      }
      await sleep(1000);
    }
    console.log(`  [WAIT] All keys busy (Round ${attempt}/5). Waiting 15s before retry...`);
    await sleep(15000);
  }

  // STOP safely instead of guessing or submitting a 0 score
  throw new Error("All API keys exhausted! Stopping safely so no low score is submitted.");
}

function parseRadioIndex(reply, optionsCount) {
  const num = reply.match(/\d+/);
  if (num) {
    const idx = parseInt(num[0], 10);
    if (idx >= 0 && idx < optionsCount) return idx;
  }
  const letter = reply.trim().match(/\b([a-f])\b/i);
  if (letter) {
    const idx = letter[1].toLowerCase().charCodeAt(0) - 97;
    if (idx >= 0 && idx < optionsCount) return idx;
  }
  throw new Error(`Invalid AI radio reply: "${reply}"`);
}

async function solveQuizPage(page) {
  const blocks = await page.locator(".que").all();
  console.log(`  Solving ${blocks.length} question(s) on this page...`);

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const qText = (await block.locator(".qtext").innerText().catch(() => "")).trim();
    if (!qText) continue;

    // 1. Radio buttons (MCQ / True-False)
    const radios = await block.locator('input[type="radio"]:not([disabled])').all();
    if (radios.length > 0) {
      const opts = [];
      for (let idx = 0; idx < radios.length; idx++) {
        const label = await radios[idx].evaluate((el) => {
          const row = el.closest(".r0, .r1, div, label") || el.parentElement;
          return row ? row.innerText.trim().replace(/\s+/g, " ") : "";
        });
        opts.push(`${idx}: ${label}`);
      }
      const cacheKey = `radio|${qText}|${opts.join("|")}`;
      const reply = await askAI(
        cacheKey,
        `Read the question and options carefully. Reply ONLY with the single index number (0, 1, 2, 3...) of the 100% correct option. No explanation.\n\nQuestion:\n${qText}\n\nOptions:\n${opts.join("\n")}`
      );
      const chosenIdx = parseRadioIndex(reply, radios.length);
      await radios[chosenIdx].click();
      console.log(`  Q${i + 1}: Selected radio ${chosenIdx}`);
      await sleep(500);
      continue;
    }

    // 2. Checkboxes (Multi-select)
    const checkboxes = await block.locator('input[type="checkbox"]:not([disabled])').all();
    if (checkboxes.length > 0) {
      const opts = [];
      for (let idx = 0; idx < checkboxes.length; idx++) {
        const label = await checkboxes[idx].evaluate((el) => {
          const row = el.closest(".r0, .r1, div, label") || el.parentElement;
          return row ? row.innerText.trim().replace(/\s+/g, " ") : "";
        });
        opts.push(`${idx}: ${label}`);
      }
      const cacheKey = `checkbox|${qText}|${opts.join("|")}`;
      const reply = await askAI(
        cacheKey,
        `Select ALL correct options. Reply ONLY with a JSON array of index numbers, e.g. [0, 2]. No explanation.\n\nQuestion:\n${qText}\n\nOptions:\n${opts.join("\n")}`
      );
      const nums = (reply.match(/\d+/g) || []).map((n) => parseInt(n, 10)).filter((n) => n >= 0 && n < checkboxes.length);
      if (nums.length === 0) throw new Error(`Invalid AI checkbox reply: "${reply}"`);
      for (const idx of nums) {
        if (!(await checkboxes[idx].isChecked())) await checkboxes[idx].click();
      }
      console.log(`  Q${i + 1}: Checked [${nums.join(", ")}]`);
      await sleep(500);
      continue;
    }

    // 3. Dropdowns (Matching)
    const selects = await block.locator("select:not([disabled])").all();
    if (selects.length > 0) {
      for (const sel of selects) {
        const options = await sel.locator("option").allInnerTexts();
        const label = await sel.evaluate((el) => {
          const row = el.closest("tr");
          return row ? row.innerText.trim().replace(/\s+/g, " ") : "Match item";
        });
        const cacheKey = `select|${qText}|${label}|${options.join("|")}`;
        const reply = await askAI(
          cacheKey,
          `Pick the exact matching option index (never 0 if it says Choose). Reply ONLY with one number.\n\nQuestion: ${qText}\nItem: ${label}\nChoices:\n${options.map((o, k) => `${k}: ${o}`).join("\n")}`
        );
        const match = reply.match(/\d+/);
        if (!match) throw new Error(`Invalid AI dropdown reply: "${reply}"`);
        const idx = parseInt(match[0], 10);
        await sel.selectOption({ index: idx });
      }
      console.log(`  Q${i + 1}: Matched dropdowns`);
      await sleep(500);
      continue;
    }

    // 4. Short Answer / Text input
    const inputs = await block.locator('input[type="text"]:not([disabled]), input[type="number"]:not([disabled])').all();
    if (inputs.length > 0) {
      const cacheKey = `text|${qText}`;
      const reply = await askAI(
        cacheKey,
        `Reply ONLY with the exact short answer (a word, phrase, or number). No explanation.\n\nQuestion:\n${qText}`
      );
      for (const inp of inputs) {
        await inp.fill(reply);
      }
      console.log(`  Q${i + 1}: Filled short answer`);
      await sleep(500);
    }
  }
}

async function runForStudent(student, index) {
  console.log(`\n========== STUDENT ${index + 1}/${STUDENTS.length}: ${student.user} ==========`);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const reattemptCount = {};

  try {
    await page.goto("https://digitalamhara.et/dl/login/index.php", { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.fill("#username", student.user);
    await page.fill("#password", student.pass);
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60000 }),
      page.click("#loginbtn")
    ]);

    if (page.url().includes("/login/")) {
      console.log(`Login failed for ${student.user}. Skipping student.`);
      return;
    }
    console.log("Logged in successfully!");

    for (const courseUrl of COURSE_URLS) {
      console.log(`\nOpening course: ${courseUrl}`);
      await page.goto(courseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

      const firstAct = page.locator('li.activity a.aalink[href*="/mod/"], a[href*="/mod/quiz/"], a[href*="/mod/page/"]').first();
      if (await firstAct.count()) {
        const href = await firstAct.getAttribute("href");
        if (href) {
          await page.goto(href, { waitUntil: "domcontentloaded", timeout: 60000 });
        } else {
          await firstAct.evaluate((el) => el.click());
          await page.waitForLoadState("domcontentloaded");
        }
      }

      for (let step = 0; step < 1000; step++) {
        const url = page.url();
        console.log(`[Step ${step + 1}] ${url}`);

        const markDoneBtn = page.locator('button:has-text("Mark as done")').first();
        if (await markDoneBtn.count()) {
          await markDoneBtn.click().catch(() => {});
          await sleep(1000);
        }

        if (url.includes("/mod/quiz/attempt.php")) {
          await solveQuizPage(page);
          const nextBtn = page.locator('input[name="next"], button[name="next"], .mod_quiz-next-nav').first();
          if (await nextBtn.count()) {
            await nextBtn.click();
            await page.waitForLoadState("domcontentloaded");
            continue;
          }
        } else if (url.includes("/mod/quiz/summary.php")) {
          const submitBtn = page.locator('button:has-text("Submit all and finish"), input[value*="Submit all and finish"]').first();
          if (await submitBtn.count()) {
            await submitBtn.click();
            await sleep(1000);
            const confirmBtn = page.locator('.modal-dialog button:has-text("Submit all and finish")').first();
            if (await confirmBtn.count()) await confirmBtn.click();
            await page.waitForLoadState("domcontentloaded");
            await sleep(1500);
            continue;
          }
        } else if (url.includes("/mod/quiz/view.php")) {
          // 1. New or unfinished quiz
          const startBtn = page.locator(
            'button:has-text("Attempt quiz"):not(:has-text("Re-attempt")), button:has-text("Continue your attempt"), button:has-text("Continue the last attempt")'
          ).first();

          if (await startBtn.count()) {
            await startBtn.click();
            await sleep(1000);
            const modalStart = page.locator('.modal-dialog button:has-text("Start attempt")').first();
            if (await modalStart.count()) await modalStart.click();
            await page.waitForLoadState("domcontentloaded");
            continue;
          }

          // 2. Re-attempt ONLY if not passed yet (so next module unlocks)
          const reattemptBtn = page.locator('button:has-text("Re-attempt quiz")').first();
          if (await reattemptBtn.count()) {
            const pageText = (await page.locator("#region-main").innerText().catch(() => "")).toLowerCase();
            const isPassed =
              pageText.includes("done: receive a passing grade") ||
              pageText.includes("done: receive a grade");
            const isFailed =
              pageText.includes("failed:") ||
              pageText.includes("to do: receive a passing grade") ||
              pageText.includes("not yet passed");

            const tries = reattemptCount[url] || 0;
            if (!isPassed && isFailed && tries < 2) {
              reattemptCount[url] = tries + 1;
              console.log(`  Not passed yet! Re-attempting quiz (Try ${tries + 1}/2)...`);
              await reattemptBtn.click();
              await sleep(1000);
              const modalStart = page.locator('.modal-dialog button:has-text("Start attempt")').first();
              if (await modalStart.count()) await modalStart.click();
              await page.waitForLoadState("domcontentloaded");
              continue;
            }
          }
        } else {
          // Reading/Session page: wait 2.5s so Moodle registers "Viewed"
          await sleep(2500);
        }

        const nextAct = page.locator('#next-activity-link, .next-activity-link a, a:has-text("Next activity")').first();
        if (await nextAct.count()) {
          const nextHref = await nextAct.getAttribute("href");
          if (nextHref) {
            await page.goto(nextHref, { waitUntil: "domcontentloaded", timeout: 60000 });
          } else {
            await nextAct.evaluate((el) => el.click());
            await page.waitForLoadState("domcontentloaded");
          }
        } else {
          console.log(`Course finished for ${student.user}!`);
          break;
        }
        await sleep(1200);
      }
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  if (STUDENTS.length === 0) throw new Error("No STUDENTS provided!");
  if (API_KEYS.length === 0) throw new Error("No GROQ_API_KEYS configured in Secrets!");
  if (COURSE_URLS.length === 0) throw new Error("No COURSE_URLS configured in Secrets!");

  for (let i = 0; i < STUDENTS.length; i++) {
    await runForStudent(STUDENTS[i], i);
  }
  console.log("\nAll students processed!");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
