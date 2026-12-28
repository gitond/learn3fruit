/// LIBRARY IMPORTS ///
import { ObjectDetector, FilesetResolver } from '@mediapipe/tasks-vision';
/// APPLICATION MODULE IMPORTS ///
import { startCamera, stopCamera, getCameraState, getCameraFps } from './camera.js';

/// DOM STUFF ///
// environment & debug related
const statusElement = document.querySelector('#status');
const browserStatusElement = document.querySelector('#browser-status');
const applicationStatusElement = document.querySelector('#application-status');
const modelStatusElement = document.querySelector('#model-status');
const protocolStatusElement = document.querySelector('#protocol-status');
const secureContextStatusElement = document.querySelector('#secure-context-status');
const mediaDevicesStatusElement = document.querySelector('#media-devices-status');
const getUserMediaStatusElement = document.querySelector('#get-user-media-status');
const hostnameStatusElement = document.querySelector('#hostname-status');
const portStatusElement = document.querySelector('#port-status');
const originStatusElement = document.querySelector('#origin-status');

// inference test related
const imageWrapperElement = document.querySelector('#image-wrapper');
const imageInputElement = document.querySelector('#image-input');
const testImageElement = document.querySelector('#test-image');
const canvasElement = document.querySelector('#output-canvas');
const runButton = document.querySelector('#run-btn');
const imageOutputBoxElement = document.querySelector('#image-output-box');

// camera related
const cameraVideoElement = document.querySelector('#camera-video');
const webcamCanvasElement = document.querySelector('#webcam-output-canvas');
const cameraStartBtn = document.querySelector('#camera-start-btn');
const cameraStopBtn = document.querySelector('#camera-stop-btn');
const cameraStatusElement = document.querySelector('#camera-status');

// measurement related
const measurementRenderingsElement = document.querySelector('#measurement-renderings');
const webcamOutputBoxElement = document.querySelector('#webcam-output-box');
const recordCsvToggle = document.querySelector('#record-csv-toggle');
const downloadCsvBtn = document.querySelector('#download-csv-btn');
const recordStatusElement = document.querySelector('#record-status');
const downloadTrackingBtn = document.querySelector('#download-tracking-btn');

/// APPLICATION STATE ///
let objectDetector = null;
let currentObjectUrl = null;
let imageReady = false;
let fpsAnimationInterval = null; // Used to update the UI FPS reading on a timer
let inferenceInterval = null; // Timer reference for periodic camera inference (inference fps)
let measurementInterval = null;

let samplingCount = 0;
let inferenceCount = 0;
let inferenceLatencyMs = 0;
let measurementWindowStart = null;
let isRecording = false;
let recordedData = []; // Stores array of measurement objects
let sessionStartTime = null;

let instanceCounter = 0; // For tracking instanceId generation

// Detections + tracking recorder (independent of the FPS CSV recorder)
let trackingRecordingData = [];
let trackingSessionMetadata = null;
let trackingFrameIndex = 0;
let isTrackingRecording = false;
let trackingRecordingFinalized = false;

// Global tracker instance
let tracker = null;

function updateRunButtonState() { runButton.disabled = !(objectDetector && imageReady); }


/// CONFIG CONSTANTS ///
const TARGET_SAMPLING_FPS = 8;
const TRACKING_SCHEMA_VERSION = 1;




/// TRACKER DATA STRUCTURES & ADAPTERS ///

/**
 * Constants governing tracking configuration.
 */
const TRACKER_CONFIG = {
  // Lifecycle thresholds
  CONFIRMATION_FRAMES: 2,     // Required consecutive detections before promotion from TENTATIVE
  MISSING_FRAMES_LIMIT: 5,    // Consecutive missed frames before marking DELETED

  // Matching thresholds (in pixel space)
  LOOSE_MATCH_DISTANCE_PX: 40,    // Standard match threshold for category matches/flip-flops
  TIGHT_MATCH_DISTANCE_PX: 15,    // Strict threshold for mismatched categories without flip-flop history
  BACKUP_MATCH_DISTANCE_PX: 60,   // Velocity-direction alignment fallback threshold

  // Scene context
  MIN_SCENE_ACTIVITY_SAMPLES: Math.ceil(TARGET_SAMPLING_FPS / 2),    // Require ½ s of measurements before starting to build scene context
  SCENE_INACTIVITY_THRESHOLD_MS: 2000,                               // How long to smooth zero-frames over?
  HISTORICAL_TRACK_RETENTION_MS: 10000                               // How long to keep past tracks in history?
};

/**
 * Enumeration of lifecycle states for an object track instance.
 */
const TrackStatus = {
  TENTATIVE: 'TENTATIVE',
  CONFIRMED: 'CONFIRMED',
  TEMPORARILY_MISSING: 'TEMPORARILY_MISSING',
  DELETED: 'DELETED'
};

/**
 * Represents a single normalized observation extracted from a detector output frame.
 */
class Observation {
  /**
   * @param {Object} params
   * @param {number} params.timestamp - Capture timestamp (e.g., performance.now())
   * @param {string} params.category - Primary category label
   * @param {number} params.detectionConfidence - Raw score from the detector (0.0 - 1.0)
   * @param {Object} params.boundingBox - Original bounding box { originX, originY, width, height, angle }
   * @param {Object} params.center - Calculated pixel coordinates { centerX, centerY }
   */
  constructor({ timestamp, category, detectionConfidence, boundingBox, center }) {
    this.timestamp = timestamp;
    this.category = category;
    this.detectionConfidence = detectionConfidence;
    this.boundingBox = boundingBox;
    this.center = center;
  }
}

/**
 * Represents a persistent hypothesis that multiple observations belong to the same physical object.
 */
class Track {
  /**
   * @param {string} instanceId - Unique identifier (e.g. "#1")
   * @param {Observation} initialObservation - First observation that spawned this track
   */
  constructor(instanceId, initialObservation) {
    this.instanceId = instanceId;
    this.status = TrackStatus.TENTATIVE;

    // Core spatial state (in pixel coordinates)
    this.center = { ...initialObservation.center };
    this.boundingBox = { ...initialObservation.boundingBox };
    this.velocity = { vx: 0, vy: 0 }; // Velocity vector in pixels/ms

    // Temporal evidence & history (bounded sliding window of 5 observations max)
    this.history = [initialObservation];
    this.categoryHistory = { [initialObservation.category]: 1 };
    this.currentCategory = initialObservation.category;

    // Detection metadata & track history tracker
    this.lastDetectionConfidence = initialObservation.detectionConfidence;
    this.hasBeenConfirmed = false;

    // Counters and timestamps
    this.createdAt = initialObservation.timestamp;
    this.updatedAt = initialObservation.timestamp;
    this.consecutiveHits = 1;
    this.consecutiveMisses = 0;
  }

  /*
   * Creates a sanitized historical representation of this track.
   *
   * Preserves identity and descriptive information while clearing
   * operational tracking state.
   *
   * Does not modify the original Track instance
   *
   * @returns {Track} Historical track representation
   */
  toHistoricalTrack() {
    return {
      instanceId: this.instanceId,
      status: TrackStatus.DELETED,

      center: { ...this.center },

      boundingBox: {
        originX: 0,
        originY: 0,
        width: 0,
        height: 0,
        angle: 0
      },

      velocity: {
        vx: 0,
        vy: 0
      },

      history: [],

      categoryHistory: { ...this.categoryHistory },
      currentCategory: this.currentCategory,

      lastDetectionConfidence: 0,
      hasBeenConfirmed: this.hasBeenConfirmed,

      createdAt: this.createdAt,
      updatedAt: this.updatedAt,

      consecutiveHits: 0,
      consecutiveMisses: 0
    };
  }

  /*
   * Appends a new observation, updates velocity, center, bounding box, and timestamps.
   * Maintains a maximum sliding history window of 5 observations.
   *
   * @param {Observation} observation
   */
  addObservation(observation) {
    this.history.push(observation);
    if (this.history.length > 5) {
      this.history.shift();
    }

    // Manipulating cateogry data
    this.categoryHistory[observation.category] = (this.categoryHistory[observation.category] || 0) + 1; // Every time an observation is added, its category's count increases by one. A previously unseen category starts at 1.
    this.currentCategory = observation.category;

    this.center = { ...observation.center };
    this.boundingBox = { ...observation.boundingBox };
    this.lastDetectionConfidence = observation.detectionConfidence;
    this.updatedAt = observation.timestamp;

    // Recalculate velocity based on updated observation history
    this.velocity = calculateVelocity(this.history);
  }

  /*
   * Updates track state upon a successful observation match (Hit).
   *
   * @param {Observation} observation
   */
  markHit(observation) {
    this.addObservation(observation);

    this.consecutiveHits += 1;
    this.consecutiveMisses = 0;

    // Lifecycle status transitions
    if (this.status === TrackStatus.TEMPORARILY_MISSING) {
      this.status = this.hasBeenConfirmed ? TrackStatus.CONFIRMED : TrackStatus.TENTATIVE;
    } else if (this.status === TrackStatus.TENTATIVE && this.consecutiveHits >= TRACKER_CONFIG.CONFIRMATION_FRAMES) {
      this.status = TrackStatus.CONFIRMED;
      this.hasBeenConfirmed = true;
    }
  }

  /*
   * Updates track state upon a missing observation in a frame (Miss).
   */
  markMiss() {
    this.consecutiveHits = 0;
    this.consecutiveMisses += 1;

    // Lifecycle status transitions
    if (this.consecutiveMisses >= TRACKER_CONFIG.MISSING_FRAMES_LIMIT) {
      this.status = TrackStatus.DELETED;
    } else {
      this.status = TrackStatus.TEMPORARILY_MISSING;
    }
  }

  /*
   * Checks if a category label exists in this track's category history.
   *
   * @param {string} targetCategory
   * @returns {boolean}
   */
  hasCategoryInHistory(targetCategory) {
    return Object.hasOwn(this.categoryHistory, targetCategory);
  }
}

/**
 * Data structure exposing current state to downstream consumers (AR Renderer, Trajectory, etc.).
 */
class TrackerOutput {
  /**
   * @param {number} timestamp
   * @param {Track[]} tracks
   */
  constructor(timestamp, tracks = []) {
    this.timestamp = timestamp;
    this.tracks = tracks;
  }
}

/**
 * Calculates the center point of a bounding box in pixel coordinates.
 *
 * @param {Object} boundingBox - { originX, originY, width, height }
 * @returns {{ centerX: number, centerY: number }}
 */
function calculateCenter(boundingBox) {
  return {
    centerX: boundingBox.originX + boundingBox.width / 2,
    centerY: boundingBox.originY + boundingBox.height / 2
  };
}

/**
 * Adapts a MediaPipe detection item into an internal Observation data structure.
 *
 * @param {Object} detection - Single item from MediaPipe detectionResult.detections
 * @param {number} timestamp - High-resolution timestamp (e.g. performance.now())
 * @returns {Observation}
 */
function toObservation(detection, timestamp = performance.now()) {
  const primaryCategory = detection.categories?.[0];
  const categoryName = primaryCategory?.categoryName || 'unknown';
  const detectionConfidence = primaryCategory?.score || 0;

  const boundingBox = {
    originX: detection.boundingBox.originX,
    originY: detection.boundingBox.originY,
    width: detection.boundingBox.width,
    height: detection.boundingBox.height,
    angle: detection.boundingBox.angle || 0
  };

  const center = calculateCenter(boundingBox);

  return new Observation({
    timestamp,
    category: categoryName,
    detectionConfidence,
    boundingBox,
    center
  });
}

function getTrackerConfigurationSnapshot() {
  return {
    CONFIRMATION_FRAMES: TRACKER_CONFIG.CONFIRMATION_FRAMES,
    MISSING_FRAMES_LIMIT: TRACKER_CONFIG.MISSING_FRAMES_LIMIT,
    LOOSE_MATCH_DISTANCE_PX: TRACKER_CONFIG.LOOSE_MATCH_DISTANCE_PX,
    TIGHT_MATCH_DISTANCE_PX: TRACKER_CONFIG.TIGHT_MATCH_DISTANCE_PX,
    BACKUP_MATCH_DISTANCE_PX: TRACKER_CONFIG.BACKUP_MATCH_DISTANCE_PX
  };
}



/// LOADING & SETUP ///
async function startApplication() {
  applicationStatusElement.textContent = 'Initializing MediaPipe Vision WASM...';
  setStatus('Loading runtime...');

  downloadTrackingBtn.disabled = true;

  try {
    // 1. Resolve WASM assets served from /wasm/
    const vision = await FilesetResolver.forVisionTasks('/wasm'); // No slash at the end; Would break file system
    applicationStatusElement.textContent = 'MediaPipe WASM initialized.';

    // 2. Load and compile the model file directly
    modelStatusElement.textContent = 'Fetching and compiling model.tflite...';

    // objectDetector is a global variable from the state machine
    objectDetector = await ObjectDetector.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: '/models/model.tflite',
        delegate: 'CPU' // Or 'GPU'
      },
      scoreThreshold: 0.35,
      runningMode: 'IMAGE'
    });

    // Initialize the tracking engine
    tracker = new InsDetTracker();

    modelStatusElement.textContent = 'Model loaded and compiled successfully!';
    setStatus('Application started successfully.');

    // Save instance to state and bind listeners
    // - generic
    imageInputElement.addEventListener('change', handleImageSelection);
    runButton.addEventListener('click', () => runUploadedImageInference(objectDetector));
    updateRunButtonState();
    // - measurements
    recordCsvToggle.addEventListener('change', handleToggleRecording);
    downloadCsvBtn.addEventListener('click', downloadCsvFile);
    downloadTrackingBtn.addEventListener('click', downloadTrackingFile);
    // - camera
    cameraStartBtn.addEventListener('click', handleStartCamera);
    cameraStopBtn.addEventListener('click', handleStopCamera);
    cameraStartBtn.disabled = false;

    console.log('ObjectDetector ready:', objectDetector);
    return objectDetector;
  } catch (error) {
    console.error('Failed to initialize MediaPipe ObjectDetector:', error);
    setStatus(`Error: ${error.message}`);
    modelStatusElement.textContent = 'Failed to load/compile.';
    cameraStartBtn.disabled = true;
    runButton.disabled = true;
  }
}


/// IMAGE HANDLING FUNCTIONS ///
function resetImageSelection() {
  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }
  imageReady = false;

  resetImageUI();
}

function handleImageSelection(event) {
  const file = event.target.files[0];
  if (!file) return;

  // Enforce JPG/JPEG validation in JS
  const validTypes = ['image/jpeg', 'image/jpg'];
  const hasJpgExtension = /\.(jpe?g)$/i.test(file.name);

  if (!validTypes.includes(file.type) && !hasJpgExtension) {
    alert('Please select a valid .jpg or .jpeg image.');
    event.target.value = '';
    resetImageSelection();
    return;
  }

  loadSelectedImage(file);
}

/**
 * Loads a File object into an HTMLImageElement and returns a Object URL reference.
 * Pure data/DOM-node setup without UI status updates.
 */
function loadImageElement(file, imageElement) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);

    imageElement.onload = () => {
      resolve({ objectUrl, naturalWidth: imageElement.naturalWidth, naturalHeight: imageElement.naturalHeight });
    };

    imageElement.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Failed to load image into element.'));
    };

    imageElement.src = objectUrl;
  });
}

async function loadSelectedImage(file) {
  resetImageSelection();

  try {
    const { objectUrl, naturalWidth, naturalHeight } = await loadImageElement(file, testImageElement);

    // Store URL reference for cleanup later
    currentObjectUrl = objectUrl;
    imageReady = true;

    // Update UI state with loaded image properties
    prepareImageUIForInference(naturalWidth, naturalHeight);
  } catch (error) {
    resetImageSelection();
    imageOutputBoxElement.textContent = 'Failed to load selected image.';
  }
}


/// WEBCAM HANDLING ///
async function handleStartCamera() {
  // Update button states & status text during request
  cameraStartBtn.disabled = true;
  cameraStatusElement.textContent = 'Requesting camera access...';

  try {
    await startCamera(cameraVideoElement);

    // Successfully started
    cameraStopBtn.disabled = false;
    cameraStatusElement.textContent = 'Camera active (running)';

    // Mapping camera canvas coordinate system to actual webcam frames
    prepareWebcamCanvas();

    // Start UI update timer for rendering current FPS
    startFpsUiLoop();

    // Start a fresh recording session if the toggle is checked
    if (recordCsvToggle.checked) {
      restartRecordingSessionForCamera();
    }

    // Start running inference at specified FPS
    startInferenceMeasurements();
    startCameraInferenceLoop(TARGET_SAMPLING_FPS);
  } catch (error) {
    cameraStartBtn.disabled = false;
    cameraStopBtn.disabled = true;


    // Camera related error-classification
    const cameraState = getCameraState();

    if (cameraState === 'denied') {
      cameraStatusElement.textContent =
        'Error: Camera access denied by user or browser.';
    } else if (cameraState === 'no-camera') {
      cameraStatusElement.textContent = 'Error: No camera device found.';
    } else {
      cameraStatusElement.textContent =
        `Error: ${error.message || 'Unable to access camera.'}`;
    }
  }
}

function handleStopCamera() {
  stopCamera();
  stopFpsUiLoop();
  stopCameraInferenceLoop();
  stopInferenceMeasurements();

  // Reset UI
  cameraStartBtn.disabled = false;
  cameraStopBtn.disabled = true;

  cameraStatusElement.textContent = 'Camera stopped';
  webcamOutputBoxElement.textContent = 'Camera stopped';

  measurementRenderingsElement.textContent = 'Awaiting measurements...';

  webcamCanvasElement
    .getContext('2d')
    .clearRect(
      0,
      0,
      webcamCanvasElement.width,
      webcamCanvasElement.height
    );

  // Finalize recording when the camera stops
  if (isRecording) {
    finalizeRecordingForCameraStop();

    // Reset the shared toggle without invoking the toggle handler again
    recordCsvToggle.checked = false;
  }
}

function startFpsUiLoop() {
  stopFpsUiLoop();

  fpsAnimationInterval = setInterval(() => {
    if (getCameraState() === 'running') {
      updateMeasurementRendering();
    }
  }, 250);
}

function stopFpsUiLoop() {
  if (fpsAnimationInterval) {
    clearInterval(fpsAnimationInterval);
    fpsAnimationInterval = null;
  }
}



/// WEBCAM INFERENCE MEASUREMENTS ///
function startInferenceMeasurements() {
  stopInferenceMeasurements();

  samplingCount = 0;
  inferenceCount = 0;
  inferenceLatencyMs = 0;
  measurementWindowStart = performance.now();

  measurementInterval = setInterval(() => {
    const now = performance.now();
    const elapsedSeconds = (now - measurementWindowStart) / 1000;

    if (elapsedSeconds <= 0) { return; }

    const cameraFps = getCameraFps();
    const samplingFps = samplingCount / elapsedSeconds;
    const inferenceFps = inferenceCount / elapsedSeconds;

    if (isRecording) {
      recordedData.push({
        timestamp: new Date().toISOString(),
        cameraFps: Number(cameraFps.toFixed(2)),
        samplingFps: Number(samplingFps.toFixed(2)),
        inferenceFps: Number(inferenceFps.toFixed(2)),
        latencyMs: Number(inferenceLatencyMs.toFixed(2))
      });
      if (recordStatusElement) {
        recordStatusElement.textContent = `Recording... (${recordedData.length} samples)`;
      }
    }

    updateMeasurementRendering();

    samplingCount = 0;
    inferenceCount = 0;
    measurementWindowStart = now;
  }, 1000);
}

function stopInferenceMeasurements() {
  if (measurementInterval) {
    clearInterval(measurementInterval);
    measurementInterval = null;
  }
  samplingCount = 0;
  inferenceCount = 0;
  inferenceLatencyMs = 0;
  measurementWindowStart = null;
}

function handleToggleRecording(event) {
  isRecording = event.target.checked;

  if (isRecording) {
    // Existing FPS CSV recorder.
    recordedData = [];
    sessionStartTime = new Date();
    downloadCsvBtn.disabled = true;

    // New, independent tracking recorder.
    startTrackingRecording();

    recordStatusElement.textContent = 'Recording started...';
    return;
  }

  // Stop both recorders.
  stopTrackingRecording();

  const sampleCount = recordedData.length;

  if (sampleCount > 0) {
    downloadCsvBtn.disabled = false;
    recordStatusElement.textContent =
      `Stopped. ${sampleCount} FPS samples ready.`;
  } else {
    downloadCsvBtn.disabled = true;
    recordStatusElement.textContent =
      'Stopped (no FPS samples recorded).';
  }
}

function downloadCsvFile() {
    if (recordedData.length === 0) return;

    // 1. Build CSV content string
    const headers = ['Timestamp', 'Camera_FPS', 'Sampling_FPS', 'Inference_FPS', 'Latency_MS'];
    const rows = recordedData.map(d =>
        `"${d.timestamp}",${d.cameraFps},${d.samplingFps},${d.inferenceFps},${d.latencyMs}`
    );
    const csvContent = [headers.join(','), ...rows].join('\n');

    // 2. Format ISO Timestamp for file name: fps_YYYYMMDD_HHMMSS.csv
    const ts = sessionStartTime || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
    const filename = `fps_${timeStr}.csv`;

    // 3. Create downloadable Blob URL
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    // 4. Trigger browser download
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.setAttribute('download', filename);
    document.body.appendChild(anchor);
    anchor.click();

    // 5. Cleanup
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
}

function generateTrackingExperimentId() {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');

  const uniqueSuffix = crypto.randomUUID().slice(0, 8);

  return `tracking_${timestamp}_${uniqueSuffix}`;
}

function startTrackingRecording() {
  trackingRecordingData = [];
  trackingFrameIndex = 0;

  const now = new Date();

  trackingSessionMetadata = {
    record_type: 'metadata',
    schema_version: TRACKING_SCHEMA_VERSION,
    experiment_id: generateTrackingExperimentId(),
    scenario: '',
    custom_notes: '',
    tracker_config: getTrackerConfigurationSnapshot(),
    target_sampling_fps: TARGET_SAMPLING_FPS,
    start_time_utc: now.toISOString(),
    end_time_utc: null,
    frame_count: 0
  };

  isTrackingRecording = true;
  trackingRecordingFinalized = false;
  downloadTrackingBtn.disabled = true;

  recordStatusElement.textContent =
    'Recording FPS and detections + tracking...';
}

function stopTrackingRecording() {
  if (!isTrackingRecording) return;

  isTrackingRecording = false;
  trackingRecordingFinalized = true;

  if (trackingSessionMetadata) {
    trackingSessionMetadata.end_time_utc =
      new Date().toISOString();

    trackingSessionMetadata.frame_count =
      trackingRecordingData.length;
  }

  downloadTrackingBtn.disabled =
    trackingRecordingData.length === 0;

  if (trackingRecordingData.length > 0) {
    recordStatusElement.textContent =
      `Recording stopped. ${trackingRecordingData.length} tracking frames ready.`;
  }
}

function recordTrackingFrame(
  detectionResult,
  trackerOutput,
  timestampMs
) {
  if (!isTrackingRecording || !trackingSessionMetadata) return;

  // Snapshot both objects at the time of this inference.
  // JSON serialization also converts class instances into plain data.
  const detectionsSnapshot = JSON.parse(
    JSON.stringify(detectionResult ?? null)
  );

  const trackerStateSnapshot = JSON.parse(
    JSON.stringify(trackerOutput ?? null)
  );

  trackingRecordingData.push({
    record_type: 'frame',
    frame_index: trackingFrameIndex,
    timestamp_ms: timestampMs,
    detections: detectionsSnapshot,
    tracker_state: trackerStateSnapshot
  });

  trackingFrameIndex++;
}

function downloadTrackingFile() {
  if (
    !trackingRecordingFinalized ||
    !trackingSessionMetadata ||
    trackingRecordingData.length === 0
  ) {
    return;
  }

  const lines = [
    JSON.stringify(trackingSessionMetadata),
    ...trackingRecordingData.map(record => JSON.stringify(record))
  ];

  const blob = new Blob(
    [lines.join('\n') + '\n'],
    { type: 'application/x-ndjson;charset=utf-8' }
  );

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = `${trackingSessionMetadata.experiment_id}.jsonl`;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Delay revocation slightly to allow the browser to begin the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function restartRecordingSessionForCamera() {
  // Called only when the shared toggle is checked.
  // Starting a new camera run begins a fresh recording session.
  if (!recordCsvToggle.checked) return;

  isRecording = true;

  // Reset the existing FPS CSV recorder.
  recordedData = [];
  sessionStartTime = new Date();
  downloadCsvBtn.disabled = true;

  // Reset the new tracking recorder.
  startTrackingRecording();

  recordStatusElement.textContent =
    'Recording started for the new camera run...';
}

function finalizeRecordingForCameraStop() {
  // Finalize the JSONL session.
  stopTrackingRecording();

  // End FPS recording without clearing its collected data.
  isRecording = false;

  if (recordedData.length > 0) {
    downloadCsvBtn.disabled = false;
  } else {
    downloadCsvBtn.disabled = true;
  }
}




/// INFERENCE STUFF ///
/**
 * Runs object detection on an image element.
 *
 * This is the core inference operation. It deliberately has
 * no knowledge of UI rendering or where the image came from.
 *
 * @param {ObjectDetector} detector
 * @param {HTMLImageElement, HTMLVideoElement} imageElement
 * @returns {DetectionResult}
 */
function runInference(detector, imageElement) {
  return detector.detect(imageElement);
}

/**
 * Runs inference using the currently loaded uploaded image
 * and performs the existing uploaded-image UI/rendering.
 *
 * @param {ObjectDetector} detector
 */
function runUploadedImageInference(detector) {
  if (!imageReady) {
    imageOutputBoxElement.textContent =
      'No valid image loaded, please select an image...';
    return;
  }

  imageOutputBoxElement.textContent = 'Running inference...';

  const detectionResult = runInference(
    detector,
    testImageElement
  );

  // Bbox rendering
  renderDetectionResult(
    detectionResult,
    canvasElement
  );

  // Textual output
  const summaryText = `Inference complete. Detected ${detectionResult.detections.length} object(s).\n\n`;
  imageOutputBoxElement.textContent = summaryText + renderDetectionResultText(detectionResult);

}

/**
 * Captures the current frame from the webcam video element,
 * runs inference through the existing detector pipeline,
 * and renders the detection result.
 */
function runWebcamFrameInference() {
  if (getCameraState() !== 'running') {
    webcamOutputBoxElement.textContent = 'Camera is not active.';
    return false;
  }

  prepareWebcamCanvas();

  webcamOutputBoxElement.textContent = 'Running inference on camera frame...';

  const inferenceStart = performance.now();

  // detector.detect() accepts HTMLVideoElement directly and extracts the current frame
  const detectionResult = runInference(objectDetector, cameraVideoElement);

  // Update tracking state with current frame detection results
  const frameTimestamp = performance.now();
  const trackerOutput = tracker.updateState(detectionResult, frameTimestamp);

  // Record detector input and the resulting tracker state together.
  recordTrackingFrame(
    detectionResult,
    trackerOutput,
    frameTimestamp
  );


  const inferenceEnd = performance.now();
  inferenceLatencyMs = inferenceEnd - inferenceStart;

  inferenceCount++;

  /* Debug prints. Comment out what you need. Dev time. */
  // Inference result output. Several times per s. Comment out when not using.
  //console.log(`[Webcam inference] ${inferenceLatencyMs.toFixed(2)} ms`, detectionResult);
  /*
  // Log active tracks info
  if (trackerOutput.tracks.length > 0) {
    const trackSummaries = trackerOutput.tracks.map(t => `${t.instanceId} [${t.currentCategory}]: ${t.status}`).join(' | ');
    console.log(`[InsDetTracker] Active tracks: ${trackSummaries}`);
  }
  /*
  // Detection results vs tracker state
  console.log(detectionResult);
  console.log(tracker);
  console.log("TRACKS IN STATE OUTSIDE THE TRACKER:", tracker.tracks.map(t => ({ id: t.instanceId, status: t.status, category: t.currentCategory, missingFrames: t.consecutiveMisses })));
  */

  // Visual output
  renderDetectionResult(
    detectionResult,
    webcamCanvasElement
  );

  const summaryText = `[Camera Snapshot] Detected ${detectionResult.detections.length} object(s).\n\n`;
  webcamOutputBoxElement.textContent = summaryText + renderDetectionResultText(detectionResult);
  return true;
}

/**
 * Starts running frame inference periodically at a specified frame rate.
 * @param {number} fps - Target detections per second (e.g., 5)
 */
function startCameraInferenceLoop(fps = 5) {
  stopCameraInferenceLoop(); // Clear any existing loop

  const intervalMs = 1000 / fps; // 5 FPS = 200ms per frame
  inferenceInterval = setInterval(() => {
    if (getCameraState() === 'running' && objectDetector) {
      const sampled = runWebcamFrameInference();

      if (sampled) {
        samplingCount++;
      }
    }
  }, intervalMs);
}

function stopCameraInferenceLoop() {
  if (inferenceInterval) {
    clearInterval(inferenceInterval);
    inferenceInterval = null;
  }
}


/// TRACKER: PREDICTIONS & MATCHING ///

/*
 * Calculates velocity vector (pixels/ms) from a track's observation history
 * using a moving average over recent points.
 *
 * @param {Observation[]} history - Sequence of observations for a track, ordered chronologically
 * @param {number} [maxPoints=5] - Maximum number of recent observations to include
 * @returns {{ vx: number, vy: number }} Smoothed velocity components in pixels per millisecond
 */
function calculateVelocity(history, maxPoints = 5) {
  if (!Array.isArray(history) || history.length < 2) {
    return { vx: 0, vy: 0 };
  }

  // Take up to maxPoints recent observations from the tail of history
  const sampleWindow = history.slice(-maxPoints);

  let totalVx = 0;
  let totalVy = 0;
  let segmentCount = 0;

  // Compute delta v across consecutive pairs in the sample window
  for (let i = 1; i < sampleWindow.length; i++) {
    const current = sampleWindow[i];
    const previous = sampleWindow[i - 1];

    const dt = current.timestamp - previous.timestamp;
    if (dt > 0) {
      const dx = current.center.centerX - previous.center.centerX;
      const dy = current.center.centerY - previous.center.centerY;

      totalVx += dx / dt;
      totalVy += dy / dt;
      segmentCount++;
    }
  }

  if (segmentCount === 0) {
    return { vx: 0, vy: 0 };
  }

  // Return averaged velocity components across all evaluated segments
  return {
    vx: totalVx / segmentCount,
    vy: totalVy / segmentCount
  };
}

/**
 * Predicts the expected position of a track at a future timestamp.
 *
 * @param {Track} track - The target track object
 * @param {number} targetTimestamp - Target time in milliseconds
 * @returns {{ predictedCenterX: number, predictedCenterY: number }} Projected center coordinates
 */
function predictNextPosition(track, targetTimestamp) {
  const currentCenter = track.center;
  const lastUpdated = track.updatedAt ?? targetTimestamp;
  const dt = targetTimestamp - lastUpdated;

  const { vx, vy } = track.velocity;

  if (dt <= 0 || (vx === 0 && vy === 0)) {
    return {
      predictedCenterX: currentCenter.centerX,
      predictedCenterY: currentCenter.centerY
    };
  }

  return {
    predictedCenterX: currentCenter.centerX + vx * dt,
    predictedCenterY: currentCenter.centerY + vy * dt
  };
}

/*
 * Calculates Euclidean distance between two point objects { centerX, centerY }.
 *
 * @param {{ centerX: number, centerY: number }} p1
 * @param {{ centerX: number, centerY: number }} p2
 * @returns {number} Distance in pixels
 */
function calculateDistance(p1, p2) {
  const dx = p1.centerX - p2.centerX;
  const dy = p1.centerY - p2.centerY;
  return Math.sqrt(dx * dx + dy * dy);
}

/*
 * Matches new observations to existing active tracks using spatial predictions,
 * category history weighting, and directional velocity scoring
 * across 4 priority tiers.
 *
 * @param {Track[]} existingTracks - Array of active Track objects
 * @param {Observation[]} newObservations - Array of new frame observations
 * @returns {{
 *   matches: Array<{ track: Track, observation: Observation }>,
 *   unmatchedTracks: Track[],
 *   unmatchedObservations: Observation[]
 * }}
 */
function matchObservationsToTracks(existingTracks = [], newObservations = []) {
  if (!Array.isArray(existingTracks) || existingTracks.length === 0) {
    return {
      matches: [],
      unmatchedTracks: [...existingTracks],
      unmatchedObservations: [...newObservations]
    };
  }

  if (!Array.isArray(newObservations) || newObservations.length === 0) {
    return {
      matches: [],
      unmatchedTracks: [...existingTracks],
      unmatchedObservations: []
    };
  }

  // Derive target timestamp dynamically from the incoming observation batch
  const targetTimestamp = newObservations[0]?.timestamp ?? performance.now();

  const matches = [];
  const assignedTrackIds = new Set();
  const assignedObservationIndices = new Set();

  // 1. Compute predicted positions for all candidate tracks at the incoming frame timestamp
  const trackPredictions = existingTracks.map(track => {
    const predictedPos = predictNextPosition(track, targetTimestamp);
    return {
      track,
      predictedCenter: {
        centerX: predictedPos.predictedCenterX,
        centerY: predictedPos.predictedCenterY
      }
    };
  });

  // 2. Build candidate pairs categorized by strict priority tiers
  const candidatePairs = [];

  trackPredictions.forEach(({ track, predictedCenter }) => {
    newObservations.forEach((observation, obsIndex) => {
      const distance = calculateDistance(predictedCenter, observation.center);
      const isHistoricalTrack = track.status === TrackStatus.DELETED;
      const isExactCategoryMatch = track.currentCategory === observation.category;
      const isHistoricalCategoryMatch = Object.hasOwn(track.categoryHistory, observation.category);

      const hasAllowedCategoryMatch = isHistoricalTrack
        ? isHistoricalCategoryMatch
        : isExactCategoryMatch || isHistoricalCategoryMatch;

      let priorityTier = null;

      // Tier 1: Tight distance & Historical Category Match
      if (distance <= TRACKER_CONFIG.TIGHT_MATCH_DISTANCE_PX && hasAllowedCategoryMatch) {
        priorityTier = 1;
      }
      // Tier 2: Tight distance & Any New Category (active tracks only)
      else if (!isHistoricalTrack && distance <= TRACKER_CONFIG.TIGHT_MATCH_DISTANCE_PX) {
        priorityTier = 2;
      }
      // Tier 3: Loose distance & Historical Category Match ONLY
      else if (distance <= TRACKER_CONFIG.LOOSE_MATCH_DISTANCE_PX && hasAllowedCategoryMatch) {
        priorityTier = 3;
      }
      // Tier 4: Backup distance (<= 60px) & Historical Category Match ONLY
      else if (distance <= TRACKER_CONFIG.BACKUP_MATCH_DISTANCE_PX && hasAllowedCategoryMatch) {
        priorityTier = 4;
      }

      if (priorityTier !== null) {
        candidatePairs.push({
          track,
          observation,
          obsIndex,
          distance,
          priorityTier
        });
      }
    });
  });

  // 3. Resolve ambiguities by sorting primarily by priority tier and secondarily by distance
  candidatePairs.sort((a, b) => {
    if (a.priorityTier !== b.priorityTier) {
      return a.priorityTier - b.priorityTier;
    }
    return a.distance - b.distance;
  });

  // 4. Greedy assignment based on strict priority ordering
  candidatePairs.forEach(pair => {
    if (!assignedTrackIds.has(pair.track.instanceId) && !assignedObservationIndices.has(pair.obsIndex)) {
      assignedTrackIds.add(pair.track.instanceId);
      assignedObservationIndices.add(pair.obsIndex);
      matches.push({
        track: pair.track,
        observation: pair.observation
      });
    }
  });

  // 5. Gather remaining unmatched tracks and observations
  const unmatchedTracks = existingTracks.filter(track => !assignedTrackIds.has(track.instanceId));
  const unmatchedObservations = newObservations.filter((_, index) => !assignedObservationIndices.has(index));

  return {
    matches,
    unmatchedTracks,
    unmatchedObservations
  };
}





/// TRACKER LIFECYCLE & STATE MANAGEMENT ///

/*
 * Generates a unique instance identifier for newly spawned tracks.
 * @returns {string}
 */
function generateInstanceId() {
  instanceCounter += 1;
  return `#${instanceCounter}`;
}

/*
 * Primary tracker implementation managing internal active track states,
 * match lifecycle processing, track purging, and aggregated state snapshots.
 */
class InsDetTracker {
  constructor() {
    this.reservedHistoricalTrackIds = new Set();

    /** @type {Track[]} */
    this.tracks = [];
    this.historicalTracks = [];

    /** @type {Object} */
    this.sceneContext = {
      averageConfirmedTrackCount: 0,
      averageSamples: 0,
      warmupConfirmedTrackCountSamples: 0,
      inactivityStartedAt: null,
    };
  }

  /*
   * Updates the running average of confirmed object population
   * using the current post-lifecycle track states.
   *
   * Zero-track samples are excluded.
   *
   * @param {number} [timestamp=performance.now()] - Timestamp of the frame
   */
  updateSceneContext(timestamp = performance.now()) {
    const confirmedTrackCount = this.tracks.filter(track =>
      track.hasBeenConfirmed && (
        track.status === TrackStatus.CONFIRMED ||
        track.status === TrackStatus.TEMPORARILY_MISSING
      )
    ).length;

    const context = this.sceneContext;

    if (confirmedTrackCount > 0) {
      // Activity has returned. Clear the inactivity timer.
      if (context.inactivityStartedAt !== null) {
        context.inactivityStartedAt = null;
        context.warmupConfirmedTrackCountSamples = 0;
      }

      // Update the running average using positive samples.
      context.averageSamples += 1;

      context.averageConfirmedTrackCount +=
        (confirmedTrackCount - context.averageConfirmedTrackCount) /
        context.averageSamples;

      // Continue collecting warmup samples until the threshold is reached
      if (!this.isSceneContextWarmedUp()) {
        context.warmupConfirmedTrackCountSamples += 1;
      }

      return;
    }

    // No confirmed tracks. Only start tracking inactivity once warmed up.
    if (!this.isSceneContextWarmedUp()) {
      return;
    }

    // Start measuring inactivity.
    if (context.inactivityStartedAt === null) {
      context.inactivityStartedAt = timestamp;
      return;
    }

    const inactivityDuration = timestamp - context.inactivityStartedAt;

    // Ignore zero samples during short inactivity.
    if (
      inactivityDuration < TRACKER_CONFIG.SCENE_INACTIVITY_THRESHOLD_MS
    ) {
      return;
    }

    // Sustained inactivity: include zero in the running average.
    context.averageSamples += 1;

    context.averageConfirmedTrackCount +=
      (0 - context.averageConfirmedTrackCount) /
      context.averageSamples;
  }

  /*
   *
   * Determines whether enough valid scene activity samples
   * have been collected to consider the population estimate usable.
   *
   * @returns {boolean}
   */
  isSceneContextWarmedUp() {
    return (
      this.sceneContext.warmupConfirmedTrackCountSamples >=
      TRACKER_CONFIG.MIN_SCENE_ACTIVITY_SAMPLES
    );
  }

  /*
   * Retires historical tracks stored for too long
   *
   * @param {number} [timestamp=performance.now()] - Timestamp of the frame
   */
  expireHistoricalTracks(timestamp=performance.now()) {
    this.historicalTracks = this.historicalTracks.filter(track =>
      timestamp - track.updatedAt <=
      TRACKER_CONFIG.HISTORICAL_TRACK_RETENTION_MS
    );
  }

  reviveHistoricalTracks(unmatchedObservations) {
    const availableHistoricalTracks = this.historicalTracks.filter(
      track => !this.reservedHistoricalTrackIds.has(track.instanceId)
    );

    const matchResult = matchObservationsToTracks(
      availableHistoricalTracks,
      unmatchedObservations
    );

    const revivedTracks = matchResult.matches.map(
      ({ track: historicalTrack, observation }) => {
        // Reserve this historical identity while revival is tentative.
        this.reservedHistoricalTrackIds.add(
          historicalTrack.instanceId
        );

        // Initialize a normal tentative Track using the original identity.
        const revivedTrack = new Track(
          historicalTrack.instanceId,
          observation
        );

        // Restore the historical category counts and include this observation.
        revivedTrack.categoryHistory = {
          ...historicalTrack.categoryHistory
        };

        revivedTrack.categoryHistory[observation.category] =
          (revivedTrack.categoryHistory[observation.category] || 0) + 1;

        // Restore the original creation time.
        revivedTrack.createdAt = historicalTrack.createdAt;

        return revivedTrack;
      }
    );

    return {
      revivedTracks,
      unmatchedObservations: matchResult.unmatchedObservations
    };
  }

  resolveHistoricalReservations(tracks) {
    tracks
      .filter(track =>
        this.reservedHistoricalTrackIds.has(track.instanceId)
      ).forEach(track => {
        if (track.status === TrackStatus.CONFIRMED) {
          // Revival succeeded: permanently consume the historical record.
          this.historicalTracks = this.historicalTracks.filter(
            historicalTrack =>
              historicalTrack.instanceId !== track.instanceId
          );

          this.reservedHistoricalTrackIds.delete(track.instanceId);
        } else if (track.status === TrackStatus.DELETED) {
          // Revival failed: release the reservation but retain history.
          this.reservedHistoricalTrackIds.delete(track.instanceId);
        }
      });
  }



  /*
   * Stores eligible deleted tracks in historical storage.
   *
   * Storage capacity is estimated using the average confirmed
   * track population from sceneContext.
   *
   * Tracks are grouped by their category signature, which consists
   * of the sorted keys in categoryHistory.
   *
   * @param {Track[]} deletedTracks
   */
  storeDeletedTracks(deletedTracks) {
    const capacity = Math.ceil(
      this.sceneContext.averageConfirmedTrackCount
    );

    const getCategorySignature = track =>
      JSON.stringify(Object.keys(track.categoryHistory).sort());

    deletedTracks
      .filter(track => track.hasBeenConfirmed)
      .forEach(track => {
        const historicalTrack = track.toHistoricalTrack();

        const signature = getCategorySignature(historicalTrack);

        const matchingSignatureTracks = this.historicalTracks.filter(
          existingTrack =>
            getCategorySignature(existingTrack) === signature
        );

        // Add the record if historical storage has available capacity.
        if (matchingSignatureTracks.length < capacity) {
          this.historicalTracks.push(historicalTrack);
          return;
        }

        // Find the oldest record with the same category signature.
        const oldestMatchingTrack = matchingSignatureTracks.reduce(
          (oldest, candidate) =>
            candidate.updatedAt < oldest.updatedAt
              ? candidate
              : oldest
        );

        const oldestIndex = this.historicalTracks.indexOf(
          oldestMatchingTrack
        );

        // Replace the oldest matching record.
        this.historicalTracks.splice(oldestIndex, 1, historicalTrack);
      });
  }

  /*
   * Processes a single detection result payload, performs observation transformation,
   * matches observations against existing tracks, applies lifecycle state updates,
   * and purges deleted tracks.
   *
   * @param {Object} detectionResult - Raw MediaPipe detection result object
   * @param {number} [timestamp=performance.now()] - Timestamp of the frame
   * @returns {TrackerOutput} Aggregated tracked state payload
   */
  updateState(detectionResult, timestamp = performance.now()) {
    // 1. Convert raw detections into an array of Observation objects
    const detections = detectionResult?.detections ?? [];
    const newObservations = detections.map(det => toObservation(det, timestamp));

    // 2. Perform spatial & temporal observation-to-track matching
    const matchResult = matchObservationsToTracks(this.tracks, newObservations);

    // 3. Post-matching lifecycle updates
    // A. Process matches (hits)
    matchResult.matches.forEach(({ track, observation }) => {
      track.markHit(observation);
    });

    // B. Process unmatched tracks (misses)
    matchResult.unmatchedTracks.forEach(track => {
      track.markMiss();
    });

    // C. Dealing with initial unmatched observations
    // C.1 Try to recover identities from historical tracks before creating entirely new tentative tracks.
    const historicalMatchResult = this.reviveHistoricalTracks(
      matchResult.unmatchedObservations
    );

    // C.2 Create new identities only for observations that remain unmatched.
    const newTracks = historicalMatchResult.unmatchedObservations.map(
      observation => {
        const id = generateInstanceId();
        return new Track(id, observation);
      }
    );

    // 4. Combine revived and genuinely new tracks.
    const updatedTracks = [...this.tracks, ...historicalMatchResult.revivedTracks, ...newTracks];

    // 5. Resolve any historical reservations before removing deleted tracks
    this.resolveHistoricalReservations(updatedTracks);

    // 6. Store eligible deleted tracks before removing them
    const deletedTracks = updatedTracks.filter(
      track => track.status === TrackStatus.DELETED
    );

    // 7. Remove deleted tracks from active tracking
    this.tracks = updatedTracks.filter(track => track.status !== TrackStatus.DELETED);

    // 8. Update scene context using post-lifecycle track states
    this.updateSceneContext(timestamp);
    //console.log(this.sceneContext);

    // 9. Selected deleted tracks to history
    this.storeDeletedTracks(deletedTracks);

    // 10. Remove stale deleted tracks from history
    this.expireHistoricalTracks(timestamp);

    // 11. Return aggregated tracked state snapshot
    return this.getTrackedState(timestamp);
  }

  /*
   * Exposes current active tracks wrapped in a formal TrackerOutput object.
   *
   * @param {number} [timestamp=performance.now()]
   * @returns {TrackerOutput}
   */
  getTrackedState(timestamp = performance.now()) {
    const activeTracks = this.tracks.filter(track => track.status !== TrackStatus.DELETED);
    return new TrackerOutput(timestamp, activeTracks);
  }
}



/// DISPLAYING & RENDERING FUNCTIONS ///
// Helper to generate a consistent HSL color based on string hash
function getLabelColor(label) {
  let hash = 0;
  for (let i = 0; i < label.length; i++) {
    hash = label.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash % 360);
  return `hsl(${hue}, 85%, 45%)`;
}

function setStatus(message) {
  statusElement.textContent = message;
}

function checkBrowser() {
  browserStatusElement.textContent = navigator.userAgent;

  protocolStatusElement.textContent = window.location.protocol;

  secureContextStatusElement.textContent =
    window.isSecureContext ? 'Yes' : 'No';

  mediaDevicesStatusElement.textContent =
    navigator.mediaDevices ? 'Available' : 'Unavailable';

  getUserMediaStatusElement.textContent =
    navigator.mediaDevices?.getUserMedia
      ? 'Available'
      : 'Unavailable';

  hostnameStatusElement.textContent =
    window.location.hostname;

  portStatusElement.textContent =
    window.location.port || '(default)';

  originStatusElement.textContent =
    window.location.origin;

  return true;
}

/**
 * Renders detection bounding boxes and labels onto a canvas.
 *
 * @param {DetectionResult} detectionResult
 * @param {HTMLCanvasElement} canvasElement
 */
function renderDetectionResult(detectionResult, canvasElement) {
  const ctx = canvasElement.getContext('2d');

  // Clear any previous render
  ctx.clearRect(0, 0, canvasElement.width, canvasElement.height);

  if (detectionResult.detections.length === 0) {
    return;
  }

  detectionResult.detections.forEach((detection) => {
    const box = detection.boundingBox;
    const category = detection.categories[0];
    const label = category.categoryName || category.displayName || 'Unknown';
    const score = (category.score * 100).toFixed(1);
    const color = getLabelColor(label);

    // 1. Draw Bounding Box
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, Math.round(canvasElement.width / 300));
    ctx.strokeRect(
      box.originX,
      box.originY,
      box.width,
      box.height
    );

    // 2. Prepare Label Text
    const text = `${label} ${score}%`;
    const fontSize = Math.max(14, Math.round(canvasElement.width / 50));
    ctx.font = `bold ${fontSize}px sans-serif`;

    const textMetrics = ctx.measureText(text);
    const textWidth = textMetrics.width;
    const textHeight = fontSize + 6;

    // 3. Draw Label Background Box
    let labelY = box.originY - textHeight;

    // Keep label inside top border if box is at the very edge
    if (labelY < 0) {
      labelY = box.originY;
    }

    ctx.fillStyle = color;
    ctx.fillRect(
      box.originX,
      labelY,
      textWidth + 8,
      textHeight
    );

    // 4. Draw Label Text
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(
      text,
      box.originX + 4,
      labelY + fontSize
    );
  });
}

/**
 * Formats detection results into a plain-text table or structured list.
 *
 * @param {DetectionResult} detectionResult
 * @returns {string} Formatted text output
 */
function renderDetectionResultText(detectionResult) {
  if (!detectionResult || detectionResult.detections.length === 0) {
    return 'No objects detected above score threshold.';
  }

  const lines = [
    'class           confidence      location',
    '------------------------------------------------------------------'
  ];

  detectionResult.detections.forEach((detection) => {
    const category = detection.categories[0];
    const label = (category?.categoryName || category?.displayName || 'Unknown').padEnd(16, ' ');
    const score = `${((category?.score || 0) * 100).toFixed(1)}%`.padEnd(16, ' ');

    const box = detection.boundingBox;
    const location = `x: ${Math.round(box.originX)}, y: ${Math.round(box.originY)}, w: ${Math.round(box.width)}, h: ${Math.round(box.height)}`;

    lines.push(`${label}${score}${location}`);
  });

  return lines.join('\n');
}

function resetImageUI() {
  if (imageWrapperElement) {
    imageWrapperElement.style.display = 'none';
  }
  testImageElement.src = '';

  const ctx = canvasElement.getContext('2d');
  ctx.clearRect(0, 0, canvasElement.width, canvasElement.height);

  imageOutputBoxElement.textContent = 'Awaiting inference execution...';
  updateRunButtonState();
}

function prepareImageUIForInference(width, height) {
  canvasElement.width = width;
  canvasElement.height = height;
  imageWrapperElement.style.display = 'block';
  updateRunButtonState();
}

function prepareWebcamCanvas() {
  const width = cameraVideoElement.videoWidth;
  const height = cameraVideoElement.videoHeight;

  if (width === 0 || height === 0) {
    return;
  }

  if (
    webcamCanvasElement.width !== width ||
    webcamCanvasElement.height !== height
  ) {
    webcamCanvasElement.width = width;
    webcamCanvasElement.height = height;
  }
}

function updateMeasurementRendering() {
  if (!measurementRenderingsElement) {
    return;
  }

  const currentFps = getCameraFps();

  const elapsedSeconds =
    measurementWindowStart === null
      ? 0
      : (performance.now() - measurementWindowStart) / 1000;

  const samplingFps =
    elapsedSeconds > 0
      ? samplingCount / elapsedSeconds
      : 0;

  const inferenceFps =
    elapsedSeconds > 0
      ? inferenceCount / elapsedSeconds
      : 0;

  measurementRenderingsElement.textContent =
    `[Webcam measurements] ` +
    `Camera: ${currentFps.toFixed(2)} FPS | ` +
    `Sampling: ${samplingFps.toFixed(2)} FPS | ` +
    `Inference: ${inferenceFps.toFixed(2)} FPS | ` +
    `Latency: ${inferenceLatencyMs.toFixed(2)} ms`;
}

/// ACTUALLY RUNNING THIS FILE ///
checkBrowser();
startApplication();
