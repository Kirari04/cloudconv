package media

import (
	"errors"
	"strings"
)

// ValidateSource runs after assembly, when the actual streams are known.
func ValidateSource(info ProbeInfo, target string) error {
	if outputKind(strings.ToLower(strings.TrimSpace(target))) == "audio" && !info.HasAudio {
		return errors.New("this file has no audio track to extract")
	}
	return nil
}

// CropRatio returns only supported ratios, never arbitrary filter expressions.
func (o Options) CropRatio() (int, int) {
	switch o.Crop {
	case "1:1":
		return 1, 1
	case "16:9":
		return 16, 9
	case "9:16":
		return 9, 16
	case "4:3":
		return 4, 3
	case "3:4":
		return 3, 4
	case "4:5":
		return 4, 5
	}
	return 0, 0
}

func (o Options) validateEdits(target Format) error {
	video := isVideoContainer(target.ID)
	audio := target.MediaType == "audio"
	if audio && (o.Rotation != 0 || o.Mirror || o.Crop != "") {
		return errors.New("visual edits require a video or image output")
	}
	if !isOneOf(o.Rotation, 0, 90, 180, 270) {
		return errors.New("rotation must be 0, 90, 180 or 270 degrees")
	}
	if w, _ := o.CropRatio(); o.Crop != "" && w == 0 {
		return errors.New("unsupported crop ratio")
	}
	if o.OriginalSize && (!video || o.MaxHeight != 0) {
		return errors.New("original size requires a video output without a height limit")
	}
	if o.Mute && !video {
		return errors.New("mute requires a video output")
	}
	if (!video && !audio || o.Mute) && (o.Channels != 0 || o.GainDB != 0 || o.SampleRate != 0) {
		return errors.New("audio settings require an output with sound")
	}
	if o.Mute && (o.AudioCodec != "" || o.AudioBitrate != 0) {
		return errors.New("muted video cannot specify an audio codec or bitrate")
	}
	if !isOneOf(o.Channels, 0, 1, 2) {
		return errors.New("channels must be original, mono or stereo")
	}
	if o.GainDB < -24 || o.GainDB > 24 {
		return errors.New("gain must be between -24 and 24 dB")
	}
	if o.SampleRate != 0 && (!audio || !isOneOf(o.SampleRate, 22050, 32000, 44100, 48000)) {
		return errors.New("audio output sample rate must be 22050, 32000, 44100 or 48000 Hz")
	}
	return nil
}
