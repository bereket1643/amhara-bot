const { chromium } = require("playwright");
const { execSync } = require("child_process");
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

const DEFAULT_COURSES = [
  "https://digitalamhara.et/dl/course/view.php?id=2",
  "https://digitalamhara.et/dl/course/view.php?id=3",
  "https://digitalamhara.et/dl/course/view.php?id=4"
];

const PARSED_COURSES = (process.env.COURSES || "")
  .split(/[\n,\s]+/)
  .map((c) => c.trim())
  .filter(Boolean)
  .map((c) => (c.startsWith("http") ? c : `https://digitalamhara.et/dl/course/view.php?id=${c}`));

const COURSE_URLS = PARSED_COURSES.length > 0 ? PARSED_COURSES : DEFAULT_COURSES;
const COURSE_NAMES = { "2": "Course 1", "3": "Course 2", "4": "Course 3" };

const CACHE_FILE = "answers-cache.json";
const STATUS_FILE = "status.json";

let answerCache = fs.existsSync(CACHE_FILE)
  ? JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"))
  : {};

let currentKeyIdx = 0;
let lastPushTime = 0;

const liveState = {
  status: "running",
  student: "",
  studentIndex: 0,
  totalStudents: STUDENTS.length,
  currentCourse: "",
  currentActivity: "በመጀመር ላይ...",
  courses: {},
  updatedAt: new Date().toISOString()
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function saveCache() {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(answerCache, null, 2));
}

function pushLiveStatus(force = false) {
  const now = Date.now();
  if (!force && now - lastPushTime < 30000) return;
  lastPushTime = now;

  try {
    liveState.updatedAt = new Date().toISOString();
    fs.writeFileSync(STATUS_FILE, JSON.stringify(liveState, null, 2));

    const opts = { stdio: "ignore", timeout: 8000 };
    execSync('git config user.name "github-actions[bot]"', opts);
    execSync('git config user.email "github-actions[bot]@users.noreply.github.com"', opts);
    execSync(`git add ${STATUS_FILE}`, opts);
    execSync('git commit -m "chore: update live status [skip ci]"', opts);
    execSync("git push", opts);
  } catch (_) {
    // ጊት push ባይሳካ ቦቱን ሳያዘገይ በጸጥታ ይቀጥላል
  }
}

async function scrollToBottom(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let totalHeight = 0;
      const timer = setInterval(() => {
        window.scrollBy(0, 450);
        totalHeight += 450;
        if (totalHeight >= document.body.scrollHeight - window.innerHeight || totalHeight > 25000) {
          clearInterval(timer);
          resolve();
        }
      }, 120);
    });
  }).catch(() => {});
  await sleep(1000);
}

async function askAI(cacheKey, prompt, bypassCache = false) {
  if (!bypassCache && answerCache[cacheKey]) {
    console.log("  [CACHE HIT] Used saved answer (0 API calls)");
    return answerCache[cacheKey];
  }

  for (let attempt = 1; attempt <= 5; attempt++) {
    for (let k = 0; k < API_KEYS.length; k++) {
      const apiKey = API_KEYS[(currentKeyIdx + k) % API_KEYS.length];

      try {
        let res, data, text;
        if (apiKey.startsWith("AIza") || apiKey.startsWith("AQ.")) {
          res = await fetch(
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
          data = await res.json();
          text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        } else if (apiKey.startsWith("gsk_")) {
          res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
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
          data = await res.json();
          text = data.choices?.[0]?.message?.content?.trim();
        } else if (apiKey.startsWith("sk-or-")) {
          res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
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
          data = await res.json();
          text = data.choices?.[0]?.message?.content?.trim();
        } else {
          continue;
        }

        if (res.ok && text) {
          currentKeyIdx = (currentKeyIdx + k + 1) % API_KEYS.length;
          answerCache[cacheKey] = text;
          saveCache();
          return text;
        } else {
          console.log(`  [API FAIL] Status ${res.status}: ${JSON.stringify(data.error || data).slice(0, 150)}`);
        }
      } catch (e) {
        console.log(`  [API Error] ${e.message}`);
      }
      await sleep(1000);
    }
    console.log(`  [WAIT] All keys busy (Round ${attempt}/5). Waiting 15s...`);
    await sleep(15000);
  }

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

async function solveQuizPage(page, bypassCache = false) {
  const blocks = await page.locator(".que").all();
  console.log(`  Solving ${blocks.length} question(s)...`);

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
        `Read the question and options carefully. Reply ONLY with the single index number (0, 1, 2, 3...) of the 100% correct option. No explanation.\n\nQuestion:\n${qText}\n\nOptions:\n${opts.join("\n")}`,
        bypassCache
      );
      const chosenIdx = parseRadioIndex(reply, radios.length);
      await radios[chosenIdx].click();
      console.log(`  Q${i + 1}: Selected radio ${chosenIdx}`);
      await sleep(400);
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
        `Select ALL correct options. Reply ONLY with a JSON array of index numbers, e.g. [0, 2]. No explanation.\n\nQuestion:\n${qText}\n\nOptions:\n${opts.join("\n")}`,
        bypassCache
      );
      const nums = (reply.match(/\d+/g) || []).map((n) => parseInt(n, 10)).filter((n) => n >= 0 && n < checkboxes.length);
      if (nums.length === 0) throw new Error(`Invalid AI checkbox reply: "${reply}"`);
      for (const idx of nums) {
        if (!(await checkboxes[idx].isChecked())) await checkboxes[idx].click();
      }
      console.log(`  Q${i + 1}: Checked [${nums.join(", ")}]`);
      await sleep(400);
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
          `Pick the exact matching option index (never 0 if it says Choose). Reply ONLY with one number.\n\nQuestion: ${qText}\nItem: ${label}\nChoices:\n${options.map((o, k) => `${k}: ${o}`).join("\n")}`,
          bypassCache
        );
        const match = reply.match(/\d+/);
        if (!match) throw new Error(`Invalid AI dropdown reply: "${reply}"`);
        const idx = parseInt(match[0], 10);
        await sel.selectOption({ index: idx });
      }
      console.log(`  Q${i + 1}: Matched dropdowns`);
      await sleep(400);
      continue;
    }

    // 4. Short Answer / Text input
    const inputs = await block.locator('input[type="text"]:not([disabled]), input[type="number"]:not([disabled])').all();
    if (inputs.length > 0) {
      const cacheKey = `text|${qText}`;
      const reply = await askAI(
        cacheKey,
        `Reply ONLY with the exact short answer (a word, phrase, or number). No explanation.\n\nQuestion:\n${qText}`,
        bypassCache
      );
      for (const inp of inputs) {
        await inp.fill(reply);
      }
      console.log(`  Q${i + 1}: Filled short answer`);
      await sleep(400);
    }
  }
}

async function checkQuizPassed(page) {
  const text = (await page.locator("#region-main").innerText().catch(() => "")).toLowerCase();
  if (text.includes("done: receive a passing grade") || text.includes("done: receive a grade")) {
    return true;
  }
  const gradeMatch = text.match(/(?:highest grade|final grade|grade):\s*([\d.]+)\s*(?:out of|\/)\s*([\d.]+)/i);
  if (gradeMatch) {
    const score = parseFloat(gradeMatch[1]);
    const max = parseFloat(gradeMatch[2]);
    if (max > 0 && score / max > 0.5) return true;
  }
  return false;
}

async function clickStartAndWait(page, btn) {
  await btn.click({ noWaitAfter: true, timeout: 90000 });
  const modalStart = page.locator(
    '.modal-dialog button:has-text("Start attempt"), .modal-dialog input[value="Start attempt"], input#id_submitbutton'
  ).first();

  // የTime limit ሳጥን ካለ ወይም ቀጥታ ወደ attempt.php ከገባ ይጠብቃል
  for (let i = 0; i < 6; i++) {
    if (page.url().includes("/mod/quiz/attempt.php")) break;
    if (await modalStart.isVisible().catch(() => false)) {
      await modalStart.click({ noWaitAfter: true, timeout: 90000 });
      break;
    }
    await sleep(600);
  }

  await page.waitForURL((u) => u.toString().includes("/mod/quiz/attempt.php"), { timeout: 90000 }).catch(() => {});
  await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
  await sleep(1500);
}

async function runForStudent(student, index) {
  console.log(`\n========== STUDENT ${index + 1}/${STUDENTS.length}: ${student.user} ==========`);
  liveState.status = "running";
  liveState.student = student.user;
  liveState.studentIndex = index + 1;
  liveState.totalStudents = STUDENTS.length;
  liveState.courses = {};
  liveState.currentActivity = "በመግባት ላይ (Logging in)...";
  pushLiveStatus(true);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(90000);
  page.setDefaultNavigationTimeout(90000);

  try {
    await page.goto("https://digitalamhara.et/dl/login/index.php", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.fill("#username", student.user);
    await page.fill("#password", student.pass);

    await page.locator("#loginbtn").click({ noWaitAfter: true, timeout: 90000 });
    await page.waitForURL((url) => !url.toString().includes("/login/"), { timeout: 90000 }).catch(() => {});
    await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});

    if (page.url().includes("/login/")) {
      console.log(`❌ Login failed for ${student.user}. Skipping student.`);
      liveState.currentActivity = "Login አልተሳካም";
      pushLiveStatus(true);
      return;
    }
    console.log("✅ Logged in successfully!");

    for (let cIdx = 0; cIdx < COURSE_URLS.length; cIdx++) {
      const courseUrl = COURSE_URLS[cIdx];
      const idMatch = courseUrl.match(/id=(\d+)/);
      const courseKey = idMatch ? (COURSE_NAMES[idMatch[1]] || `Course ${idMatch[1]}`) : `Course ${cIdx + 1}`;
      console.log(`\n📘 Opening ${courseKey}: ${courseUrl}`);
      const quizRetries = {};

      try {
        await page.goto(courseUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
        await sleep(1500);

        const allActs = page.locator('li.activity a[href*="/mod/"][href*="/view.php"]');
        const openCount = await allActs.count();
        const totalActivities = Math.max(await page.locator("li.activity").count(), openCount);
        if (!openCount) {
          console.log("⚠️ No activities found in this course. Moving to next course...");
          continue;
        }

        liveState.currentCourse = courseKey;
        liveState.courses[courseKey] = { done: 0, total: totalActivities, percent: 0, currentActivity: "በመጀመር ላይ..." };
        liveState.currentActivity = `${courseKey}: በመጀመር ላይ...`;
        pushLiveStatus(true);

        const firstHref = await allActs.first().getAttribute("href");
        if (firstHref) {
          await page.goto(firstHref, { waitUntil: "domcontentloaded", timeout: 90000 });
        } else {
          await allActs.first().evaluate((el) => el.click());
          await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
        }

        const visitedUrls = new Set();

        for (let step = 0; step < 1000; step++) {
          const url = page.url();
          const baseUrl = url.split("&forceview")[0];
          if (!url.includes("/mod/quiz/attempt.php") && !url.includes("/mod/quiz/summary.php") && !url.includes("/mod/quiz/review.php")) {
            visitedUrls.add(baseUrl);
          }

          const title = (
            await page.locator("h1, .page-header-headings h1, #region-main h2").first().innerText().catch(() => "")
          ).trim().replace(/\s+/g, " ") || `Step ${step + 1}`;

          const doneCount = Math.min(visitedUrls.size, totalActivities);
          const percent = totalActivities > 0 ? Math.min(99, Math.round((doneCount / totalActivities) * 100)) : 0;

          liveState.currentCourse = courseKey;
          liveState.currentActivity = `${courseKey} - ${title}`;
          liveState.courses[courseKey] = {
            done: doneCount,
            total: totalActivities,
            percent,
            currentActivity: title
          };
          pushLiveStatus(false);

          console.log(`[Step ${step + 1}] (${percent}%) ${title} | ${url}`);

          // 1. ገጹን እስከ ታች ስክሮል አድርግና Mark as done ካለ ንካ
          await scrollToBottom(page);
          const markDoneBtn = page.locator('button:has-text("Mark as done")').first();
          if (await markDoneBtn.count()) {
            await markDoneBtn.click({ noWaitAfter: true }).catch(() => {});
            await sleep(1500);
          }

          // 2. Quiz attempt ገጽ ላይ ከሆነ ሁሉንም ጥያቄ መልስ
          if (url.includes("/mod/quiz/attempt.php")) {
            const bypass = (quizRetries[url.split("?")[0]] || 0) > 0;
            await solveQuizPage(page, bypass);
            const nextBtn = page.locator('input[name="next"], button[name="next"], .mod_quiz-next-nav').first();
            if (await nextBtn.count()) {
              await nextBtn.click({ noWaitAfter: true });
              await page.waitForURL((u) => u.toString() !== url, { timeout: 90000 }).catch(() => {});
              await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
              await sleep(1500);
              continue;
            }
          }
          // 3. Quiz summary ገጽ ላይ ከሆነ Submit all and finish ንካ
          else if (url.includes("/mod/quiz/summary.php")) {
            const submitBtn = page.locator('button:has-text("Submit all and finish"), input[value*="Submit all and finish"]').first();
            if (await submitBtn.count()) {
              await submitBtn.click({ noWaitAfter: true });
              await sleep(2000);
              const confirmBtn = page.locator('.modal-dialog button:has-text("Submit all and finish")').last();
              if (await confirmBtn.count()) {
                await confirmBtn.click({ noWaitAfter: true });
              }
              await page.waitForURL((u) => !u.toString().includes("/summary.php"), { timeout: 90000 }).catch(() => {});
              await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
              await sleep(2000);
              continue;
            }
          }
          // 4. Quiz review ገጽ ላይ ከሆነ ወደ Quiz ዋና ገጽ ተመልሰህ ማለፉን አረጋግጥ
          else if (url.includes("/mod/quiz/review.php")) {
            const finishReview = page.locator('a:has-text("Finish review")').first();
            if (await finishReview.count()) {
              await finishReview.click({ noWaitAfter: true });
              await page.waitForURL((u) => !u.toString().includes("/review.php"), { timeout: 90000 }).catch(() => {});
              await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
              await sleep(1500);
              continue;
            }
          }
          // 5. Quiz ዋና ገጽ ላይ ከሆነ — ካላለፈ በፍጹም አያልፍም!
          else if (url.includes("/mod/quiz/view.php")) {
            const passed = await checkQuizPassed(page);
            if (!passed) {
              const startBtn = page.locator(
                'button:has-text("Attempt quiz"):not(:has-text("Re-attempt")), button:has-text("Continue your attempt"), button:has-text("Continue the last attempt")'
              ).first();

              if (await startBtn.count()) {
                await clickStartAndWait(page, startBtn);
                continue;
              }

              const reattemptBtn = page.locator('button:has-text("Re-attempt quiz")').first();
              if (await reattemptBtn.count()) {
                const tries = quizRetries[url] || 0;
                if (tries < 10) {
                  quizRetries[url] = tries + 1;
                  quizRetries["/mod/quiz/attempt.php"] = tries + 1;
                  console.log(`🔄 Quiz NOT passed! Retrying fresh (Try ${tries + 1}/10)...`);
                  await clickStartAndWait(page, reattemptBtn);
                  continue;
                } else {
                  console.log(`⛔ Quiz stuck after 10 tries (likely broken). Moving to next course.`);
                  break;
                }
              }
            } else {
              console.log("✅ Quiz passed! Proceeding to next activity...");
            }
          } else {
            await sleep(1500);
          }

          // 6. ወደ ቀጣዩ Activity ሂድ
          let nextAct = page.locator('#next-activity-link, .next-activity-link a, a:has-text("Next activity")').first();
          if (!(await nextAct.count())) {
            await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => {});
            await sleep(2000);
            nextAct = page.locator('#next-activity-link, .next-activity-link a, a:has-text("Next activity")').first();
          }

          if (await nextAct.count()) {
            const nextHref = await nextAct.getAttribute("href");
            if (nextHref) {
              await page.goto(nextHref, { waitUntil: "domcontentloaded", timeout: 90000 });
            } else {
              await nextAct.evaluate((el) => el.click());
              await page.waitForLoadState("domcontentloaded", { timeout: 90000 }).catch(() => {});
            }
          } else {
            console.log(`✅ ${courseKey} finished for ${student.user}!`);
            liveState.courses[courseKey] = {
              done: totalActivities,
              total: totalActivities,
              percent: 100,
              currentActivity: "ተጠናቋል ✓"
            };
            pushLiveStatus(true);
            break;
          }
          await sleep(1000);
        }
      } catch (courseErr) {
        console.log(`⚠️ Course error (${courseErr.message}). Moving to next course...`);
      }
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  if (STUDENTS.length === 0) throw new Error("No STUDENTS provided!");
  if (API_KEYS.length === 0) throw new Error("No GROQ_API_KEYS configured in Secrets!");

  try {
    for (let i = 0; i < STUDENTS.length; i++) {
      await runForStudent(STUDENTS[i], i);
    }
    liveState.status = "done";
    liveState.currentActivity = "ሁሉም ተጠናቋል ✓";
    pushLiveStatus(true);
    console.log("\n🎉 All students processed!");
  } catch (err) {
    liveState.status = "error";
    liveState.currentActivity = `ችግር: ${err.message}`;
    pushLiveStatus(true);
    throw err;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
