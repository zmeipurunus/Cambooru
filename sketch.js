////////////////////////////////////////////////////////////////////////////////
//                             Cambooru P5 Client                             //
//                                                                            //
//               Instructions: Run with live server inside VSC                //
//               "F" to fullscreen, left click to force capture               //
//               Auto-captures when faces stay still in frame                 //
//               Make sure backend Python script is running!                  //
////////////////////////////////////////////////////////////////////////////////

// Config
const SERVER_URL = "http://127.0.0.1:8000/tag";
const ROWS = 3;
const COLS = 5;
const STABLE_DURATION = 3000;
const COOLDOWN_DURATION = 11000;
const MOVEMENT_THRESHOLD = 25;
const FADE_AFTER = 7000;    // ms before image starts fading
const FADE_DURATION = 1000; // ms to fade out

// Sequence of images populating the grid
const POPULATION_SEQUENCE = [
  [3, 1], [2, 2], [1, 1], [2, 0], [3, 2], [1, 2], [1, 0],
  [3, 0], [4, 1], [0, 1], [4, 2], [0, 2], [4, 0], [0, 0]
];

// Filter out some tags from WD-TAGGER (they don't make sense)
const BLACKLIST = [
  "solo", "upper_body", "realistic", "photorealistic", "indoors",
  "male_focus", "female_focus", "window", "curtains", "sunlight",
  "portrait", "close-up", "traditional_media", "ceiling_light",
  "depth_of_field", "blurry", "blurry_foreground", "blurry_background",
  "pov", "no_humans", "looking_at_viewer", "painting_(medium)", "ceiling",
  "multiple_girls", "multiple_boys", "artist_name", "photo_(medium)", "3d",
  "signature", "real_life_insert"
];

// GLOBAL STATE //
let video, canvas, buffer, logoImg;
let cellSize, offsetX, offsetY;
let displayData = [];
let currentAbortController = null;

// AUTOMATION STATE //
let bodyPose, poses = [], lastPivots = [];
let isStable = false;
let stableStartTime = 0, lastShotTime = 0;
let displayProgress = 0, targetProgress = 0;
let isFlashing = false, flashStartTime = 0;


// SETUP //
function preload() {
  bodyPose = ml5.bodyPose("MoveNet");
  logoImg = loadImage("cambooru-logo.png");
}

function setup() {
  canvas = createCanvas(windowWidth, windowHeight);
  calculateGrid();

  buffer = createGraphics(480, 480);

  video = createCapture(VIDEO);
  video.size(640, 480);
  video.hide();

  bodyPose.detectStart(video, gotPoses);  // Initialise pose detection

  canvas.mousePressed(manualTrigger);
  textFont('Verdana');  // Danbooru use this font
}

// Callback for ML5 pose detection
function gotPoses(results) {
  poses = results;
}

// Dynamic UI (to some extent)
function windowResized() {
  resizeCanvas(windowWidth, windowHeight);
  calculateGrid();
}

// Toggle fullscreen with the 'F' key
function keyPressed() {
  if (key === 'f' || key === 'F') fullscreen(!fullscreen());
}


// DRAW LOOP //
function draw() {
  background(30, 30, 44);
  image(logoImg, 14, 42, 260, 58);

  // drawGrid();

  if (video.loadedmetadata) {
    let crop = getWebcamCrop();
    let camX = offsetX + (2 * cellSize);
    let camY = offsetY + (1 * cellSize);

    // Draw the cropped webcam feed in the center cell
    push();
    translate(camX + cellSize, camY);
    scale(-1, 1);
    image(video, 0, 0, cellSize, cellSize, crop.sx, crop.sy, crop.w, crop.h);
    pop();

    // Evaluate movement and draw progress indicator
    handleAutomation(camX, camY);
  }

  renderCells();
}

////////////////////////////////////////////////////////////////////////////////
//                                 RENDERING                                  //
////////////////////////////////////////////////////////////////////////////////
// Draws the empty wireframe boxes
function drawGrid() {
  stroke(50);
  noFill();
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      rect(offsetX + (c * cellSize), offsetY + (r * cellSize), cellSize, cellSize);
    }
  }
}

// Iterates through retrieved data and draws images/text in sequence
function renderCells() {
  for (let i = 0; i < displayData.length; i++) {
    if (i >= POPULATION_SEQUENCE.length) break;

    let col = POPULATION_SEQUENCE[i][0];
    let row = POPULATION_SEQUENCE[i][1];
    let x = offsetX + (col * cellSize);
    let y = offsetY + (row * cellSize);
    let item = displayData[i];

    if (item.img && item.img.width > 0) {
      let timeSinceLoad = millis() - item.loadedTime;
      let alphaMult = calcFadeAlpha(timeSinceLoad);

      drawCellImage(item.img, x, y);

      // Draw the overlay and text if the fade sequence hasn't finished
      if (alphaMult > 0) {
        noStroke();
        fill(0, 180 * alphaMult);
        rect(x, y, cellSize, cellSize);
        drawCellText(item, x, y, alphaMult);
      }
    } else {
      // Draw text at full opacity
      drawCellText(item, x, y, 1.0);
    }
  }
}

// Draws images, scales and centres it
function drawCellImage(img, x, y) {
  let scaleRatio = min(cellSize / img.width, cellSize / img.height);
  let drawW = img.width * scaleRatio;
  let drawH = img.height * scaleRatio;
  let cx = x + (cellSize - drawW) / 2;
  let cy = y + (cellSize - drawH) / 2;

  image(img, cx, cy, drawW, drawH);
}

// Renders tag label, draw shadow
function drawCellText(item, x, y, alphaMult) {
  let padding = cellSize * 0.1;
  let innerWidth = cellSize - (padding * 2);

  // Set shadow
  drawingContext.shadowOffsetX = 2;
  drawingContext.shadowOffsetY = 2;
  drawingContext.shadowBlur = 18;
  drawingContext.shadowColor = `rgba(0, 0, 0, ${alphaMult})`;

  // Draw main tag text
  fill(255, 255 * alphaMult);
  textAlign(CENTER, CENTER);
  textSize(cellSize * 0.15);
  text(item.displayTag, x + padding, y + padding, innerWidth, innerWidth - (cellSize * 0.15));

  // Draw post count text below the tag if available
  if (item.displayCount) {
    fill(150, 255 * alphaMult);
    textSize(cellSize * 0.08);
    textAlign(CENTER, BOTTOM);
    text(item.displayCount, x + padding, y + cellSize - padding, innerWidth);
  }

  // Disable shadows
  drawingContext.shadowOffsetX = 0;
  drawingContext.shadowOffsetY = 0;
  drawingContext.shadowBlur = 0;
  drawingContext.shadowColor = "transparent";
}

// Draws the tracking progress bar along the border of the center cell
function drawBorderBar(x, y, size, progress, clr) {
  if (progress <= 0.01) return;

  noStroke();
  fill(clr);

  let thickness = 6;
  let drawLen = progress * (size * 4);

  if (drawLen > 0) { let l = min(drawLen, size); rect(x, y, l, thickness); drawLen -= l; }  // Top
  if (drawLen > 0) { let l = min(drawLen, size); rect(x + size - thickness, y, thickness, l); drawLen -= l; } // R
  if (drawLen > 0) { let l = min(drawLen, size); rect(x + size - l, y + size - thickness, l, thickness); drawLen -= l; }  // Bot
  if (drawLen > 0) { let l = min(drawLen, size); rect(x, y + size - l, thickness, l); } // L
}


////////////////////////////////////////////////////////////////////////////////
//                                    MATH                                    //
////////////////////////////////////////////////////////////////////////////////

// Calculates dimensions for the grid according to window size
function calculateGrid() {
  cellSize = min(width / COLS, height / ROWS);
  offsetX = (width - (cellSize * COLS)) / 2;
  offsetY = (height - (cellSize * ROWS)) / 2;
}

// extract a center square from webcam buffer
function getWebcamCrop() {
  let minDim = min(video.width, video.height);
  return { w: minDim, h: minDim, sx: (video.width - minDim) / 2, sy: (video.height - minDim) / 2 };
}

// Check for subject counts, consolidates them into one string
function parseComp(tags) {
  let comp = [];
  if (tags.includes("solo")) {
    comp.push("solo");
    if (tags.includes("1girl")) comp.push("1girl");
    else if (tags.includes("1boy")) comp.push("1boy");
    return comp.join(",");
  }

  const girlPlurals = ["6+girls", "5girls", "4girls", "multiple_girls"];
  if (girlPlurals.some(t => tags.includes(t))) comp.push("multiple_girls"); // use multiple if >3
  else if (tags.includes("3girls")) comp.push("3girls");
  else if (tags.includes("2girls")) comp.push("2girls");
  else if (tags.includes("1girl")) comp.push("1girl");

  const boyPlurals = ["6+boys", "5boys", "4boys", "multiple_boys"];
  if (boyPlurals.some(t => tags.includes(t))) comp.push("multiple_boys"); // use multiple if >3
  else if (tags.includes("3boys")) comp.push("3boys");
  else if (tags.includes("2boys")) comp.push("2boys");
  else if (tags.includes("1boy")) comp.push("1boy");

  return comp.join(",");
}

// Abbrevating long integars (K, M)
function formatCount(num) {
  if (!num || num === 0) return "";
  if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
  return num.toString();
}

// Calculate alpha/brighness of an image based on how long it's been loaded
function calcFadeAlpha(timeSinceLoad) {
  if (timeSinceLoad < FADE_AFTER) {
    return 1.0; // Fully opaque
  }
  let fadeProgress = (timeSinceLoad - FADE_AFTER) / FADE_DURATION;
  return max(1.0 - fadeProgress, 0.0); // Clamp between 0 and 1
}

////////////////////////////////////////////////////////////////////////////////
//                                 NETWORKING                                 //
////////////////////////////////////////////////////////////////////////////////

// Manual trigger capture
function manualTrigger() {
  if (!video.loadedmetadata) return;

  let currentTime = millis();

  lastShotTime = currentTime;
  isStable = false;
  isFlashing = true;
  flashStartTime = currentTime;
  displayProgress = 1.0;

  sendFrame();
}

// Queries the backend for Danbooru tag counts
async function fetchCountsForTags(tagsArray) {
  if (!tagsArray || tagsArray.length === 0) return {};

  let countsUrl = `${SERVER_URL.replace("/tag", "/tag_counts")}?tags=${encodeURIComponent(tagsArray.join(","))}`;

  try {
    let countRes = await fetch(countsUrl);
    if (!countRes.ok) return {};
    return await countRes.json();
  } catch (err) {
    console.error("Failed to fetch tag counts.", err);
    return {};
  }
}

// Packages the webcam frame and sends it to the backend for tagging
async function sendFrame() {
  if (!video.loadedmetadata) return;

  // Abort any ongoing image fetches from a previous trigger
  if (currentAbortController) currentAbortController.abort();
  currentAbortController = new AbortController();
  const signal = currentAbortController.signal;

  let crop = getWebcamCrop();
  buffer.image(video, 0, 0, buffer.width, buffer.height, crop.sx, crop.sy, crop.w, crop.h);

  buffer.elt.toBlob(async (blob) => {
    let formData = new FormData();
    formData.append('file', blob, 'webcam_frame.jpg');

    try {
      let response = await fetch(SERVER_URL, { method: 'POST', body: formData });
      if (!response.ok) return;

      let data = await response.json();
      if (data.status === "success") {
        let allKeys = Object.keys(data.character_tags).concat(Object.keys(data.general_tags));
        let compString = parseComp(allKeys);

        // Filter out blacklisted tags and restrict to the grid capacity (14)
        let newTags = allKeys.filter(tag => !BLACKLIST.includes(tag)).slice(0, 14);

        // 1. Initialize objects and trigger image fetching instantly
        displayData = newTags.map((tag, index) => {
          let item = {
            tag: tag,
            displayTag: tag.replace(/_/g, ' '),
            displayCount: "",
            img: null,
            loadedTime: 0
          };

          setTimeout(() => fetchImageForTag(tag, compString, signal, item), index * 75);
          return item;
        });

        // 2. Fetch counts asynchronously and update state objects upon completion
        fetchCountsForTags(newTags).then(countData => {
          if (!countData) return;
          for (let item of displayData) {
            let c = countData[item.tag];
            if (c) item.displayCount = formatCount(c);
          }
        });
      }
    } catch (err) {
      console.error("Network failure.", err);
    }
  }, 'image/jpeg', 0.8);
}

// Requests an image from Safebooru via the Python backend
function fetchImageForTag(tag, compString, signal, item) {
  if (signal.aborted) return;

  let requestUrl = `http://127.0.0.1:8000/fetch_image?tag=${encodeURIComponent(tag)}&t=${Date.now()}&comp=${encodeURIComponent(compString)}`;

  fetch(requestUrl, { signal: signal })
    .then(res => {
      if (!res.ok) throw new Error("Image not found");
      return res.blob();
    })
    .then(blob => {
      if (signal.aborted) return;

      let objUrl = URL.createObjectURL(blob);
      loadImage(objUrl, (loadedImg) => {
        if (!signal.aborted) {
          item.img = loadedImg;
          item.loadedTime = millis();
        }
        URL.revokeObjectURL(objUrl);
      });
    })
    .catch(err => {
      if (err.name !== 'AbortError') console.error(`Fetch failed for ${tag}:`, err);
    });
}

////////////////////////////////////////////////////////////////////////////////
//                              AUTOMATION STUFF                              //
////////////////////////////////////////////////////////////////////////////////
// Evaluates movement thresholds to trigger network requests
function handleAutomation(camX, camY) {
  let currentTime = millis();

  renderFlash(camX, camY, currentTime);

  if (currentTime - lastShotTime >= COOLDOWN_DURATION) {
    updateStabilityProgress(camX, camY, currentTime);
  } else {
    updateCooldownProgress(camX, camY, currentTime);
  }
}

function renderFlash(camX, camY, currentTime) {
  if (!isFlashing) return;
  if (currentTime - flashStartTime < 200) {
    fill(255, 220); // white flash!
    noStroke();
    rect(camX, camY, cellSize, cellSize);
  } else {
    isFlashing = false;
  }
}

function updateStabilityProgress(camX, camY, currentTime) {
  let currentNoses = getCurrentNoses();
  let movedFar = hasMovedFar(currentNoses);

  if (movedFar) {
    isStable = false;
    targetProgress = 0;
  } else {
    if (!isStable) {
      isStable = true;
      stableStartTime = currentTime;
    }
    targetProgress = constrain((currentTime - stableStartTime) / STABLE_DURATION, 0, 1);
  }

  lastPivots = currentNoses;
  displayProgress = lerp(displayProgress, targetProgress, 0.1);
  drawBorderBar(camX, camY, cellSize, displayProgress, color(53, 198, 74));

  if (targetProgress >= 1.0) {
    manualTrigger();
  }
}

function updateCooldownProgress(camX, camY, currentTime) {
  targetProgress = constrain(1.0 - ((currentTime - lastShotTime) / COOLDOWN_DURATION), 0, 1);
  displayProgress = lerp(displayProgress, targetProgress, 0.1);
  drawBorderBar(camX, camY, cellSize, displayProgress, color(253, 146, 0));
}

function getCurrentNoses() {
  return poses
    .filter(p => p.nose && p.nose.confidence > 0.3)
    .map(p => ({ x: p.nose.x, y: p.nose.y }));
}

function hasMovedFar(currentNoses) {
  if (currentNoses.length === 0 || currentNoses.length !== lastPivots.length) return true;

  return currentNoses.some(curr => {
    let minDist = Math.min(...lastPivots.map(last => dist(curr.x, curr.y, last.x, last.y)));
    return minDist > MOVEMENT_THRESHOLD;
  });
}