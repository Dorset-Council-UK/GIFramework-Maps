import type { ImageryProvider, ImageryTypes } from "cesium";
import type ImageWrapper from "ol/Image.js";
import type ImageTile from "ol/ImageTile.js";
import TileState from "ol/TileState.js";
import type BaseLayer from "ol/layer/Base.js";
import ImageLayer from "ol/layer/Image.js";
import TileLayer from "ol/layer/Tile.js";
import { get as getProjection } from "ol/proj.js";
import type Projection from "ol/proj/Projection.js";
import type ReprojTile from "ol/reproj/Tile.js";
import ImageWMS from "ol/source/ImageWMS.js";
import TileImage from "ol/source/TileImage.js";
import { getForProjection } from "ol/tilegrid.js";
import RasterSynchronizer from "olcs/RasterSynchronizer.js";
import { attributionsFunctionToCredits, extentToRectangle, isCesiumProjection } from "olcs/core.js";
import { getSourceProjection } from "olcs/util.js";

// Cesium supports providers without a discard policy, credit or proxy at runtime.
type OptionalProviderFields = "tileDiscardPolicy" | "credit" | "proxy";
type RasterImageryProvider = Omit<ImageryProvider, OptionalProviderFields> & Partial<Pick<ImageryProvider, OptionalProviderFields>>;

export default class CesiumRasterSynchronizer extends RasterSynchronizer {
  protected override convertLayerToCesiumImageries(layer: BaseLayer, viewProjection: Projection) {
    const source = layer instanceof TileLayer || layer instanceof ImageLayer ? layer.getSource() : null;
    if (!(source instanceof TileImage || source instanceof ImageWMS) || source.get("olcs_skip") || source.get("olcs_provider")) {
      return super.convertLayerToCesiumImageries(layer, viewProjection);
    }

    const sourceProjection = getSourceProjection(source) ?? viewProjection;
    if (isCesiumProjection(sourceProjection)) {
      return super.convertLayerToCesiumImageries(layer, viewProjection);
    }

    // OL-Cesium skips native grids such as British National Grid. Ask OpenLayers
    // to reproject the loaded images, keeping the source's URL and loader intact.
    const cesium = window.Cesium;
    const projection = getProjection("EPSG:3857");
    if (!projection) {
      throw new Error("OpenLayers Web Mercator projection is unavailable.");
    }
    const grid = source instanceof TileImage ? source.getTileGridForProjection(projection) : getForProjection(projection);
    const tilingScheme = new cesium.WebMercatorTilingScheme();
    const worldExtent = sourceProjection.getWorldExtent();
    const rectangle = worldExtent ? cesium.Rectangle.fromDegrees(...worldExtent) : tilingScheme.rectangle;
    const emptyImage = document.createElement("canvas");
    emptyImage.width = emptyImage.height = 1;
    const provider: RasterImageryProvider = {
      tilingScheme,
      rectangle,
      tileWidth: 256,
      tileHeight: 256,
      minimumLevel: 0,
      maximumLevel: grid.getMaxZoom(),
      hasAlphaChannel: true,
      errorEvent: new cesium.Event(),
      pickFeatures: () => undefined,
      getTileCredits: (_x, _y, level) => {
        const attributions = source.getAttributions();
        const view = this.map.getView();
        const center = view.getCenter();
        return attributions && center
          ? attributionsFunctionToCredits(attributions, level, center, view.calculateExtent(this.map.getSize()))
          : [];
      },
      requestImage: (x, y, level) => {
        const image = source instanceof TileImage
          ? source.getTile(level, x, y, 1, projection)
          : source.getImage(grid.getTileCoordExtent([level, x, y]), grid.getResolution(level), 1, projection);
        return image ? loadImage(image, emptyImage) : Promise.resolve(emptyImage);
      },
    };
    const extent = layer.get("olcs_extent") ?? layer.getExtent();
    return [new cesium.ImageryLayer(provider as ImageryProvider, {
      rectangle: extent ? extentToRectangle(extent, viewProjection) : undefined,
    })];
  }
}

function loadImage(image: ImageTile | ReprojTile | ImageWrapper, emptyImage: HTMLCanvasElement): Promise<ImageryTypes> {
  return new Promise((resolve, reject) => {
    const checkState = () => {
      // OpenLayers tiles and image wrappers use the same loading states.
      const state = image.getState();
      if (state === TileState.IDLE || state === TileState.LOADING) {
        return;
      }
      image.removeEventListener("change", checkState);
      if (state === TileState.EMPTY) {
        resolve(emptyImage);
        return;
      }
      const result = image.getImage();
      if (state === TileState.LOADED && result && !(result instanceof HTMLVideoElement)) {
        resolve(result);
      } else {
        reject(new Error("Could not load reprojected 3D imagery."));
      }
    };
    image.addEventListener("change", checkState);
    if (image.getState() === TileState.IDLE) {
      image.load();
    }
    checkState();
  });
}
