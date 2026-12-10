# Smart Robot for Industrial Inspection: AI and Web Interface

Graduation project. This part of the repository contains the **corrosion-detection model** (Track 1) and the **web interface** (Track 3) that wraps it. The robot hardware and the ROS 2 / Gazebo work are done by other team members (Track 2) and connect to this interface through `robot.py`.

## What it does
- Takes a photo (live camera in the browser, or an uploaded file) and marks the corroded surface with a **red overlay**.
- Reports the **share of the visible surface** that is corroded, the number of patches, where they are (3x3 grid of the image) and an **indicative** severity.
- Saves each inspection (photo, overlay, mask, numbers, zone, notes) in a local database, with a **review step** (accept / reject / pending, with a comment).
- Groups inspections into **runs** (Start run / End run) and shows them on the **Runs** page.
- Produces printable **reports** (all inspections, one zone, or one run), a CSV export and an **Overview** page (severity counts, zones, change per zone).
- Shows a **distance reading** and lets you drive the robot (hold a button or use W/A/S/D or the arrow keys; Space = stop). Today this runs against a **simulation**, see "Robot connection".
- Optional **AI-written text** (Gemini API): a short summary of the measurements and a separate second opinion on the photo. Both are labelled "not verified".

## Model
- U-Net with a pretrained ResNet34 encoder (`segmentation-models-pytorch`), trained for 40 epochs on 512 px images (Dice + BCE loss, Adam, cosine learning-rate schedule).
- Results on the held-out test set: IoU 0.8077, Dice 0.8936, precision 0.8628, recall 0.9267, about 0.1 s per image on the GPU.
- Weights: `runs/unet_resnet34/best_model.pt` (already in the repository, about 95 MB; do not commit it again).
- Known weaknesses: false alarms on rust-coloured surfaces that are not corroded, missed dark rust, and weaker results on blurry, tiny or dark photos. A retraining with degraded training images is prepared in `train.py` (output folder `runs/blur_aug`) but has **not been run or evaluated yet**.
- The percentage is the visible area in ONE photo from one viewpoint. It is not corrosion depth, thickness loss or remaining life.

## Run it
1. Install Python and the packages: `pip install -r requirements.txt` (make sure `flask` is listed).
2. Open a terminal **in the project folder, the one that contains `app.py`**.
3. Run `python app.py`.
4. Open http://127.0.0.1:5000 in a browser (the model needs a few seconds to load; the "Model" pill turns green).

Press `Ctrl+C` to stop. After editing a template or a script, restart the app and press `Ctrl+F5` in the browser (templates are cached until restart).

The app runs only on your own computer (`127.0.0.1`) and has **no login**. Do not expose it to a network without adding one.

## Pages
| Page | What it is |
|---|---|
| Inspection console | Camera, upload, robot controls, run box, save form, saved inspections, review window |
| Overview | Severity counts, review counts, per-zone table |
| Runs | One row per run with counts and a report link |
| Report | Printable report (`/report`, optionally `?zone=A` or `?run=3`) |

## Files
- `app.py`: web server, database, analysis, findings, AI text, reports.
- `robot.py`: the robot connection (see below). The page only uses `send_command(cmd)` and `status()`.
- `predict_one.py`: `analyze_image(path)` returns the mask, the overlay and the corrosion ratio.
- `train.py`, `evaluate.py`, `dataset_utils.py`: training and evaluation.
- `templates/` and `static/`: the pages, the script and the style.
- `inspections/`: created at run time (database, photos, results). It is in `.gitignore`, so it is never uploaded.

## Settings you may change (top of the sections in `app.py`)
- `QUALITY_CHECK` (default off): refuse photos that are too blurry or dark. The limits are only starting values and are **not calibrated** on real robot photos.
- `ENHANCE_DARK` (default on): brightens dark photos before the analysis.
- `SEVERITY_BANDS`: the percentage limits for low / medium / high. These are **indicative** and still need to be agreed with the supervisor.
- `AI_MODEL`, `AI_SEND_IMAGE`: see the next section.

## Optional AI text (Gemini)
- Create a free key in Google AI Studio and put it, alone, in a file named `gemini_key.txt` next to `app.py` (or set the `GEMINI_API_KEY` variable). The file is in `.gitignore`. **Never** put the key in code or commit it. Each team member uses their own key.
- Without a key, the whole app works; only the two AI buttons show a "No API key" message.
- The summary button sends only the measurements. The **second opinion** button sends the photo to Google; on the free tier Google may use that content to improve its products, so use it only on photos you are happy to share.
- AI text is never part of the measured result and never changes the severity.

## Robot connection
`robot.py` has two modes, set by `MODE` at the top:
- `"mock"` (default): nothing moves. A **simulated** distance reacts to the commands so the interface can be built and demonstrated. Values saved from this mode are marked `mock`/"simulated".
- `"esp32"`: talks to the ESP32 over Wi-Fi. This is **written but never tested against the real hardware**; the address, paths and speed units are placeholders until the hardware team agrees them (see `INTERFACE.md`).

The software refuses "forward" when the distance is at or below `STOP_DISTANCE_CM`. This is a convenience, **not a safety system**: the real stop must be implemented on the robot (the ESP32 should stop the motors when no command arrives for 1-2 seconds).

## Not done yet
- Real robot connection and the robot camera as image source (waiting for the hardware team).
- Retraining and the comparison old vs new model.
- Calibration of the quality limits and of the severity bands with real photos.
- Evaluation on real tank or pipe photos; the current results come from the project dataset.

## Do not commit
`inspections/`, `gemini_key.txt`, any new model file (for example `runs/blur_aug/`), `.venv/`.