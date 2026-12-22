#pragma once

// The tests must never touch the shared memory of a running overlay or game.
#include "../include/WebMapOverlayShared.h"
#define kFrameMappingName L"Local\\WebMapOverlayFrameTest"
#define kControlMappingName L"Local\\WebMapOverlayControlTest"
