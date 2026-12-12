package media

import (
	"context"
	"encoding/xml"
	"io"
	"os"
	"os/exec"
	"strings"
)

const SVGMIME = "image/svg+xml"

// Inspect only the XML root, leaving the descriptor positioned for FFprobe.
func isSVG(file *os.File) bool {
	d := xml.NewDecoder(io.NewSectionReader(file, 0, 64<<10))
	for {
		token, err := d.Token()
		if err != nil {
			return false
		}
		switch v := token.(type) {
		case xml.StartElement:
			return v.Name.Local == "svg" && (v.Name.Space == "" || v.Name.Space == "http://www.w3.org/2000/svg")
		case xml.CharData:
			if strings.TrimSpace(strings.TrimPrefix(string(v), "\uFEFF")) != "" {
				return false
			}
		}
	}
}

// RasterizeSVG runs inside the job timeout. Stdin gives librsvg no base URI
// for file references. Limit address space to 512 MiB and PNG size to 128 MiB.
func RasterizeSVG(ctx context.Context, source *os.File) (*os.File, error) {
	png, err := os.CreateTemp("", "cloudconv-*.png")
	if err != nil {
		return nil, err
	}
	defer os.Remove(png.Name())
	cmd := exec.CommandContext(ctx, "prlimit", "--as=536870912", "--fsize=134217728", "--core=0", "--", "rsvg-convert")
	cmd.Stdin, cmd.Stdout = source, png
	if err := cmd.Run(); err != nil {
		png.Close()
		return nil, err
	}
	if _, err := png.Seek(0, io.SeekStart); err != nil {
		png.Close()
		return nil, err
	}
	return png, nil
}
