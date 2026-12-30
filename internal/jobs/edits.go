package jobs

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/kirari04/cloudconv/internal/media"
)

// Rotate first so crop ratios and size limits describe the final orientation.
func visualFilters(opts media.Options) []string {
	var filters []string
	switch opts.Rotation {
	case 90:
		filters = append(filters, "transpose=clock")
	case 180:
		filters = append(filters, "hflip", "vflip")
	case 270:
		filters = append(filters, "transpose=cclock")
	}
	if opts.Mirror {
		filters = append(filters, "hflip")
	}
	if w, h := opts.CropRatio(); w != 0 {
		filters = append(filters, fmt.Sprintf("crop='min(iw,ih*%d/%d)':'min(ih,iw*%d/%d)'", w, h, h, w))
	}
	return filters
}

func appendAudioEdits(args []string, opts media.Options, opus bool) []string {
	var filters []string
	if opus && opts.Channels == 0 {
		// Let FFmpeg remap layouts such as 5.1(side) to Opus speaker layouts.
		filters = append(filters, "aformat=channel_layouts=mono|stereo|3.0|quad|5.0|5.1|6.1|7.1")
	}
	if opts.GainDB != 0 {
		filters = append(filters, fmt.Sprintf("volume=%ddB", opts.GainDB))
	}
	if len(filters) > 0 {
		args = append(args, "-af", strings.Join(filters, ","))
	}
	if opts.Channels != 0 {
		args = append(args, "-ac", strconv.Itoa(opts.Channels))
	}
	if opts.SampleRate != 0 {
		args = append(args, "-ar", strconv.Itoa(opts.SampleRate))
	}
	return args
}
