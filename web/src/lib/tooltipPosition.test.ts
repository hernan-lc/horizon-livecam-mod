import { describe, expect, it } from "bun:test";
import { tooltipStyleForAnchor } from "./tooltipPosition";

describe("fixed tooltip positioning", () => {
  it("clamps right-edge tooltips inside narrow viewports", () => {
    const style = tooltipStyleForAnchor({ left: 360, top: 100, width: 40, height: 40 }, 390, "bottom");
    expect(style.width).toBe("288px");
    expect(style.left).toBe("94px");
    expect(style.top).toBe("148px");
    expect(style.transform).toBe("none");
  });

  it("clamps left-edge tooltips inside the viewport", () => {
    const style = tooltipStyleForAnchor({ left: 0, top: 100, width: 40, height: 40 }, 390, "bottom");
    expect(style.left).toBe("8px");
  });

  it("uses translated top positioning so the tooltip height cannot extend layout", () => {
    const style = tooltipStyleForAnchor({ left: 100, top: 200, width: 40, height: 40 }, 900, "top");
    expect(style.top).toBe("192px");
    expect(style.transform).toBe("translateY(-100%)");
  });

  it("shrinks below the maximum width on very narrow viewports", () => {
    const style = tooltipStyleForAnchor({ left: 0, top: 0, width: 20, height: 20 }, 200, "bottom");
    expect(style.width).toBe("184px");
  });
});
