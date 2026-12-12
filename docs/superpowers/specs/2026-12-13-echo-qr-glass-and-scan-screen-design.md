# ECHO QR "Glass" code and the VR scan screen

Short design (small change). Branch `feat/share-posted-qr-scan`.

## Why

The share QR is a plain black-and-white code that says nothing about ECHO.
The VR scan screen had wide empty black margins and wordy copy that named
"reel or pack QR codes". The owner wants one recognisable **ECHO QR**, used
mostly on screens but also printed, and a scan screen with no filler text.

## Goals

- One ECHO QR look ("GLASS"), on screen and in the PNG download.
- Still reads as well as the plain code at normal sizes, on phones and in
  the VR scanner (jsQR).
- VR scan screen filled by the camera, no side copy; the user-facing name
  is "ECHO QR" everywhere.

Non-goals: a short-link route (discussed, not chosen), new link kinds,
animated codes.
Anti-goals: a code that phones or the VR scanner fail to read; scanning
that drops VR frames again.

## Approaches

QR (owner picked **A · GLASS**): A GLASS bevelled modules and eyes;
B WAVE vertical bars; C RINGS dots and rings. GLASS read best of the three
(10/20 hard cases vs 12/20 for the plain code; all pass at normal sizes).

Scan screen (owner picked **2**): 1 full-bleed camera, cropped to the panel
(sees about a third less of the room); **2 the 4:3 camera at full panel
height in the middle, the sides the same picture blurred and dimmed** (sees
as much as today).

## Decided

- **GLASS code**: `qrcode` matrix at error correction M; modules drawn as
  bevelled squares (0.92 module, 0.14 cut; deeper cuts stopped jsQR reading some links at 500-1400 px); the three eyes as bevelled
  rings in ink with a red (`#c2250e`) bevelled core; a 7-module hole in the
  middle holding the Echo Glass mark on an ink bevelled tile; paper
  (`#f4f1ea`) background, 4-module quiet zone.
- **Copy**: header "SCAN ECHO QR"; status chip "LOOKING FOR AN ECHO QR";
  a code that is not one: "NOT AN ECHO QR". No side text.
- **Scan screen (option 2)**: the whole panel body is camera. Centre: the
  4:3 camera at body height. Sides: the same camera blurred and dimmed.
  Red aim brackets on the centre square; the chip at the bottom centre.

## My calls (owner can correct)

- The code is built by one shared module (`web/src/lib/echoQr.js`) that
  returns an SVG; the share dialog shows it and DOWNLOAD PNG rasterises the same
  GLASS code (bevelled modules, red eyes, Echo mark) to a 1024 px PNG,
  without the dialog around it (paper background, quiet zone).
- The share dialog labels the code "ECHO QR".
- VR: the centre stays the existing `VideoTexture` mesh, resized to the new
  box; the sides are a second mesh using a 32x24 canvas copy of the camera,
  updated about 8 times a second and drawn dimmed, so the blur costs
  almost nothing. The canvas panel cuts a hole over the whole body.
- Desktop preview / workbench (no meshes): the canvas draws the camera in
  the centre and a blurred, dimmed copy on the sides.
- Other scan messages keep their meaning, reworded only where they named
  reels or packs as code kinds ("THIS REEL IS NOT AVAILABLE" stays: it is
  about the reel, not the code).
- Decode area unchanged (0.9 of the camera's short side).

## Checks

- jsQR reads the GLASS code from the PNG at 70-130 px; phone camera reads it
  from a laptop screen; the Quest scanner reads it and opens the reel.
- Quest frame drops while scanning stay at today's level.
