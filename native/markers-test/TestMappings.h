#pragma once

// The tests must never touch the shared memory of a running overlay or game.
#define WEBMAP_OVERLAY_MARKERS_MAPPING L"Local\\WebMapOverlayMarkersTest"
#include "../include/WebMapOverlayShared.h"
#define kFrameMappingName L"Local\\WebMapOverlayFrameTest"
#define kControlMappingName L"Local\\WebMapOverlayControlTest"
