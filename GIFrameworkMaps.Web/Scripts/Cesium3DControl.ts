import { Control as olControl } from "ol/control";
import { Modal } from "bootstrap";
import { GIFWMap } from "./Map";
import { addFullScreenLoader, removeFullScreenLoader } from "./Util";
import type { Cartesian2, Cartesian3, Cesium3DTileset, DynamicAtmosphereLightingType, IonResource, ScreenSpaceEventHandler, TerrainProvider, Ray } from "cesium";
import type { OLCesiumOptions } from "olcs";

export interface CesiumTerrainClick {
  longitude: number;
  latitude: number;
  windowPosition: [number, number];
  pickedObject: unknown;
}

declare global {
  interface Window {
    Cesium: typeof import("cesium");
  }
}

type OLCesiumInstance = {
  getCesiumScene(): {
    canvas: HTMLCanvasElement;
    camera: {
      moveEnd: {
        addEventListener(listener: () => void): void;
      };
      getPickRay(windowPosition: Cartesian2): Ray | undefined;
    };
    fog: {
      enabled: boolean;
      density: number;
      screenSpaceErrorFactor: number;
    };
    globe: {
      depthTestAgainstTerrain: boolean;
      enableLighting: boolean;
      lambertDiffuseMultiplier: number;
      pick(
        ray: Ray,
        scene: unknown,
      ): Cartesian3 | undefined;
    };
    atmosphere: {
      dynamicLighting: DynamicAtmosphereLightingType;
    };
    pick(windowPosition: Cartesian2): unknown;
    pickPosition(windowPosition: Cartesian2): Cartesian3 | undefined;
    pickPositionSupported: boolean;
    primitives: {
      add(primitive: unknown): unknown;
    };
    requestRender(): void;
    terrainProvider: unknown;
    verticalExaggeration: number;
  };
  getCamera(): {
    getTilt(): number;
    setTilt(tilt: number): void;
  };
  getAutoRenderLoop(): { enable(): void; disable(): void };
  getEnabled(): boolean;
  setEnabled(enabled: boolean): void;
};

const DEFAULT_CAMERA_TILT_DEGREES = 50;
const DEFAULT_TERRAIN_EXAGGERATION = 1;

interface ReparentedControl {
  element: HTMLElement;
  parent: HTMLElement;
  nextSibling: ChildNode | null;
}

export class Cesium3DControl extends olControl {
  private readonly gifwMapInstance: GIFWMap;
  private readonly toggleButton: HTMLButtonElement;
  private readonly configureButton: HTMLButtonElement;
  private readonly buildingsButton: HTMLButtonElement | undefined;
  private ol3d: OLCesiumInstance | undefined;
  private olControlsContainer: HTMLElement | null = null;
  private readonly reparentedControls: ReparentedControl[] = [];
  private readonly terrainClickListeners = new Set<(click: CesiumTerrainClick) => void>();
  private cesiumClickHandler: ScreenSpaceEventHandler | undefined;
  private isInitializing = false;
  private hasCameraTilt = false;
  private lightingEnabled = true;
  private lightingDate = Cesium3DControl.createDefaultLightingDate();
  private terrainExaggeration = DEFAULT_TERRAIN_EXAGGERATION;
  private buildingsEnabled = false;
  private buildingsUnavailable = false;
  private buildingsTileset: Promise<Cesium3DTileset> | undefined;

  constructor(gifwMapInstance: GIFWMap) {
    const element = document.createElement("div");
    element.className = "gifw-3d-control ol-unselectable ol-control";

    const toggleButton = document.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = "gifw-3d-toggle-button";
    toggleButton.title = "Switch to 3D map";
    toggleButton.setAttribute("aria-label", "Switch to 3D map");
    toggleButton.setAttribute("aria-pressed", "false");
    toggleButton.innerHTML = '<i class="bi bi-badge-3d-fill"></i>';
    element.appendChild(toggleButton);

    let buildingsButton: HTMLButtonElement | undefined;
    if (gifwMapInstance.config.enableBuildings) {
      buildingsButton = document.createElement("button");
      buildingsButton.type = "button";
      buildingsButton.className = "gifw-3d-buildings-button";
      buildingsButton.disabled = true;
      buildingsButton.hidden = true;
      element.appendChild(buildingsButton);
    }

    const configureButton = document.createElement("button");
    configureButton.type = "button";
    configureButton.className = "gifw-3d-configure-button";
    configureButton.title = "Configure 3D options";
    configureButton.setAttribute("aria-label", "Configure 3D options");
    configureButton.innerHTML = '<i class="bi bi-gear-fill"></i>';
    configureButton.disabled = true;
    configureButton.hidden = true;
    element.appendChild(configureButton);

    super({ element });

    this.gifwMapInstance = gifwMapInstance;
    this.toggleButton = toggleButton;
    this.configureButton = configureButton;
    this.buildingsButton = buildingsButton;
    this.updateBuildingsButton();
    this.toggleButton.addEventListener("click", () => {
      void this.toggle3D();
    });
    this.buildingsButton?.addEventListener("click", () => {
      void this.setBuildingsEnabled(!this.buildingsEnabled);
    });
    this.configureButton.addEventListener("click", () => {
      this.openConfigModal();
    });

    document.getElementById("3dConfigForm")?.addEventListener("submit", (event) => {
      this.updateConfigFromForm(event);
    });
    document.getElementById("terrainExaggeration")?.addEventListener("input", (event) => {
      this.updateTerrainExaggerationOutput((event.currentTarget as HTMLInputElement).value);
    });
  }

  public is3DEnabled(): boolean {
    return this.ol3d?.getEnabled() ?? false;
  }

  public getCameraTiltDegrees(): number | undefined {
    if (!this.is3DEnabled()) {
      return undefined;
    }

    return this.toDegrees(this.ol3d!.getCamera().getTilt());
  }

  public isBuildingsEnabled(): boolean {
    return this.buildingsEnabled;
  }

  public onTerrainClick(listener: (click: CesiumTerrainClick) => void): () => void {
    this.terrainClickListeners.add(listener);
    return () => this.terrainClickListeners.delete(listener);
  }

  public async setBuildingsEnabled(enabled: boolean): Promise<void> {
    if (!this.gifwMapInstance.config.enableBuildings || !this.buildingsButton || this.buildingsUnavailable) {
      return;
    }

    this.buildingsEnabled = enabled;
    this.updateBuildingsButton();
    try {
      await this.applyBuildings();
    } catch (error) {
      console.error("Could not load 3D buildings", error);
      this.buildingsEnabled = false;
      this.buildingsUnavailable = true;
      this.buildingsTileset = undefined;
      this.updateBuildingsButton();
    }

    if (this.is3DEnabled()) {
      document.getElementById(this.gifwMapInstance.id)?.dispatchEvent(
        new CustomEvent("gifw-update-permalink")
      );
    }
  }

  public async set3DEnabled(
    enabled: boolean,
    cameraTiltDegrees?: number,
    buildingsEnabled?: boolean,
  ): Promise<void> {
    if (enabled && buildingsEnabled !== undefined) {
      this.buildingsEnabled = buildingsEnabled && !!this.buildingsButton;
    }

    if (enabled === this.is3DEnabled()) {
      if (enabled && cameraTiltDegrees !== undefined) {
        this.setCameraTiltDegrees(cameraTiltDegrees);
      }
      if (enabled && buildingsEnabled !== undefined) {
        await this.setBuildingsEnabled(this.buildingsEnabled);
      }
      this.updateButton(enabled);
      return;
    }

    if (enabled && !this.ol3d) {
      await this.initialize();
    }

    if (enabled) {
      this.moveControlsToCesiumContainer();
    } else {
      this.restoreControlsToOpenLayersContainer();
    }

    this.ol3d?.setEnabled(enabled);
    if (enabled) {
      this.setCameraTiltDegrees(
        cameraTiltDegrees ?? (this.hasCameraTilt ? undefined : DEFAULT_CAMERA_TILT_DEGREES)
      );
    }
    this.updateButton(enabled);
    if (enabled) {
      await this.setBuildingsEnabled(this.buildingsEnabled);
    }
    document.getElementById(this.gifwMapInstance.id)?.dispatchEvent(
      new CustomEvent("gifw-3d-mode-changed", { detail: { enabled } })
    );
  }

  private async toggle3D(): Promise<void> {
    if (this.isInitializing) {
      return;
    }

    try {
      addFullScreenLoader(
        this.gifwMapInstance.id,
        `Switching to ${this.is3DEnabled() ? "2D" : "3D"}. Please stand by...`,
      );
      await this.set3DEnabled(!this.is3DEnabled());
      removeFullScreenLoader(this.gifwMapInstance.id);
    } catch (error) {
      console.error("Could not initialize 3D mode", error);
      this.updateButton(false);
      this.toggleButton.disabled = true;
      this.toggleButton.title = "3D map is unavailable";
      this.toggleButton.setAttribute("aria-label", this.toggleButton.title);
    }
  }

  private async initialize(): Promise<void> {
    this.isInitializing = true;
    this.toggleButton.disabled = true;

    try {
      const cesium = await import("cesium");
      window.Cesium = cesium;
      const { default: OLCesium, VectorSynchronizer, OverlaySynchronizer } = await import("olcs");
      const { default: CesiumRasterSynchronizer } = await import("./CesiumRasterSynchronizer");
      const ol3d = new OLCesium({
        map: this.gifwMapInstance.olMap,
        time: () => cesium.JulianDate.fromDate(this.lightingDate),
        // OL-Cesium's own default list includes OverlaySynchronizer, but its callback type omits it.
        createSynchronizers: (map, scene) => [
          new CesiumRasterSynchronizer(map, scene),
          new VectorSynchronizer(map, scene),
          new OverlaySynchronizer(map, scene),
        ] as ReturnType<NonNullable<OLCesiumOptions["createSynchronizers"]>>,
      });
      ol3d.setRefresh2DAfterCameraMoveEndOnly(true);
      const scene = ol3d.getCesiumScene();

      // Thin out distant terrain and its draped imagery without lowering foreground resolution.
      scene.fog.enabled = true;
      scene.fog.density = 0.006;
      scene.fog.screenSpaceErrorFactor = 8;
      scene.globe.preloadAncestors = false;
      scene.globe.depthTestAgainstTerrain = true;
      scene.globe.enableLighting = this.lightingEnabled;
      scene.terrainProvider = (await this.createTerrainProvider(cesium)) as typeof scene.terrainProvider;
      scene.verticalExaggeration = this.terrainExaggeration;
      scene.atmosphere.dynamicLighting = this.lightingEnabled
        ? cesium.DynamicAtmosphereLightingType.SUNLIGHT
        : cesium.DynamicAtmosphereLightingType.NONE;
      scene.camera.moveEnd.addEventListener(() => {
        if (ol3d.getEnabled()) {
          document.getElementById(this.gifwMapInstance.id)?.dispatchEvent(
            new CustomEvent("gifw-update-permalink")
          );
        }
      });
      this.cesiumClickHandler = new cesium.ScreenSpaceEventHandler(scene.canvas);
      this.cesiumClickHandler.setInputAction(
        (event: { position: Cartesian2 }) => {
          if (!ol3d.getEnabled() || this.isControlPosition(scene.canvas, event.position)) {
            return;
          }

          const position = this.getTerrainPosition(scene, event.position);
          if (!position) {
            return;
          }

          const cartographic = cesium.Cartographic.fromCartesian(position);
          const click: CesiumTerrainClick = {
            longitude: cesium.Math.toDegrees(cartographic.longitude),
            latitude: cesium.Math.toDegrees(cartographic.latitude),
            windowPosition: [event.position.x, event.position.y],
            pickedObject: scene.pick(event.position),
          };
          this.terrainClickListeners.forEach((listener) => listener(click));
        },
        cesium.ScreenSpaceEventType.LEFT_CLICK,
      );

      ol3d.enableAutoRenderLoop();
      this.ol3d = ol3d;
    } finally {
      this.isInitializing = false;
      this.toggleButton.disabled = false;
    }
  }

  private async createTerrainProvider(
    cesium: typeof import("cesium")
  ): Promise<TerrainProvider> {
    const customTerrainUrl = this.gifwMapInstance.config.customTerrainProviderTileJsonURL;
    if (customTerrainUrl) {
      return cesium.CesiumTerrainProvider.fromUrl(customTerrainUrl, {
        requestVertexNormals: true,
      });
    }

    const ionEndpointUrl = this.gifwMapInstance.config.cesiumIonTerrainEndpointURL;
    if (!ionEndpointUrl) {
      throw new Error("No terrain provider has been configured.");
    }

    return cesium.CesiumTerrainProvider.fromUrl(
      await this.createIonResource(cesium, ionEndpointUrl),
      { requestVertexNormals: true },
    );
  }

  private async createBuildingsTileset(
    cesium: typeof import("cesium")
  ): Promise<Cesium3DTileset> {
    const customBuildingsUrl = this.gifwMapInstance.config.customBuildingProviderTileJsonURL;
    const ionEndpointUrl = this.gifwMapInstance.config.cesiumIonBuildingsEndpointURL;
    if (!customBuildingsUrl && !ionEndpointUrl) {
      throw new Error("No buildings provider has been configured.");
    }

    const resource = customBuildingsUrl || await this.createIonResource(cesium, ionEndpointUrl);
    return cesium.Cesium3DTileset.fromUrl(resource, {
      cacheBytes: 128 * 1024 * 1024,
      maximumCacheOverflowBytes: 64 * 1024 * 1024,
      dynamicScreenSpaceErrorDensity: 0.0004,
    });
  }

  /**
   * Creates a Cesium Ion resource from an endpoint resolved by our server, which keeps the Ion API key
   * server side. The endpoint resource is re-requested by Cesium to refresh the access token when it expires.
   */
  private async createIonResource(
    cesium: typeof import("cesium"),
    endpointUrl: string,
  ): Promise<IonResource> {
    const endpointResource = new cesium.Resource({ url: endpointUrl });
    const endpoint = await endpointResource.fetchJson();
    if (!endpoint) {
      throw new Error("Could not resolve Cesium Ion asset endpoint.");
    }
    return new cesium.IonResource(endpoint, endpointResource);
  }

  private async applyBuildings(): Promise<void> {
    if (!this.ol3d || !this.buildingsButton) {
      return;
    }

    if (!this.buildingsEnabled && !this.buildingsTileset) {
      return;
    }

    const scene = this.ol3d.getCesiumScene();
    if (!this.buildingsTileset) {
      this.buildingsButton.disabled = true;
      this.buildingsTileset = this.createBuildingsTileset(window.Cesium).then((tileset) => {
        scene.primitives.add(tileset);
        return tileset;
      });
    }

    try {
      const tileset = await this.buildingsTileset;
      tileset.show = this.buildingsEnabled;
      scene.requestRender();
    } finally {
      this.buildingsButton.disabled = this.buildingsUnavailable || !this.is3DEnabled();
    }
  }

  private updateBuildingsButton(): void {
    if (!this.buildingsButton) {
      return;
    }

    this.buildingsButton.setAttribute("aria-pressed", this.buildingsEnabled.toString());
    if (this.buildingsUnavailable) {
      this.buildingsButton.disabled = true;
      this.buildingsButton.title = "3D buildings are unavailable";
    } else {
      this.buildingsButton.title = this.buildingsEnabled ? "Hide 3D buildings" : "Show 3D buildings";
    }
    this.buildingsButton.setAttribute("aria-label", this.buildingsButton.title);
    this.buildingsButton.innerHTML = this.buildingsEnabled
      ? '<i class="bi bi-buildings-fill"></i>'
      : '<i class="bi bi-buildings"></i>';
  }

  private updateButton(enabled: boolean): void {
    this.element?.classList.toggle("ol-control-active", enabled);
    this.configureButton.disabled = !enabled;
    this.configureButton.hidden = !enabled;
    if (this.buildingsButton) {
      this.buildingsButton.hidden = !enabled;
      this.buildingsButton.disabled = this.buildingsUnavailable || !enabled;
    }
    this.toggleButton.setAttribute("aria-pressed", enabled.toString());
    this.toggleButton.title = enabled ? "Switch to 2D map" : "Switch to 3D map";
    this.toggleButton.setAttribute("aria-label", this.toggleButton.title);
  }

  private setCameraTiltDegrees(tiltDegrees: number | undefined): void {
    if (tiltDegrees === undefined || !Number.isFinite(tiltDegrees) || !this.ol3d) {
      return;
    }

    const clampedTilt = Math.min(Math.max(tiltDegrees, 0), 89);
    this.ol3d.getCamera().setTilt(this.toRadians(clampedTilt));
    this.hasCameraTilt = true;
  }

  private getTerrainPosition(
    scene: OLCesiumInstance["getCesiumScene"] extends () => infer T ? T : never,
    windowPosition: Cartesian2,
  ): Cartesian3 | undefined {
    if (scene.pickPositionSupported) {
      const depthPosition = scene.pickPosition(windowPosition);
      if (depthPosition) {
        return depthPosition;
      }
    }

    const ray = scene.camera.getPickRay(windowPosition);
    return ray ? scene.globe.pick(ray, scene) : undefined;
  }

  private isControlPosition(
    canvas: HTMLCanvasElement,
    windowPosition: Cartesian2,
  ): boolean {
    const canvasRect = canvas.getBoundingClientRect();
    const element = document.elementFromPoint(
      canvasRect.left + windowPosition.x,
      canvasRect.top + windowPosition.y,
    );
    return element?.closest(".ol-control, .sidebar-button, .ol-popup") != null;
  }

  public override setMap(map: import("ol/Map").default | null): void {
    if (!map) {
      if (this.is3DEnabled()) {
        void this.set3DEnabled(false);
      }
      this.ol3d?.getAutoRenderLoop().disable();
      this.terrainClickListeners.clear();
      this.cesiumClickHandler?.destroy();
      this.cesiumClickHandler = undefined;
    } else {
      this.ol3d?.getAutoRenderLoop().enable();
    }
    super.setMap(map);
  }

  private toDegrees(radians: number): number {
    return radians * 180 / Math.PI;
  }

  private toRadians(degrees: number): number {
    return degrees * Math.PI / 180;
  }

  private static createDefaultLightingDate(): Date {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    return date;
  }

  private openConfigModal(): void {
    if (!this.is3DEnabled()) {
      return;
    }

    const enabledInput = document.getElementById("lightingConfigEnabled") as HTMLInputElement;
    const dateInput = document.getElementById("lightingConfigDate") as HTMLInputElement;
    const timeInput = document.getElementById("lightingConfigTime") as HTMLInputElement;
    const exaggerationInput = document.getElementById("terrainExaggeration") as HTMLInputElement;
    enabledInput.checked = this.lightingEnabled;
    dateInput.value = this.formatLocalDate(this.lightingDate);
    timeInput.value = this.formatLocalTime(this.lightingDate);
    exaggerationInput.value = this.terrainExaggeration.toString();
    this.updateTerrainExaggerationOutput(exaggerationInput.value);

    Modal.getOrCreateInstance("#3d-configurator-modal").show();
  }

  private updateConfigFromForm(event: SubmitEvent): void {
    event.preventDefault();

    const form = event.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) {
      return;
    }

    const enabledInput = document.getElementById("lightingConfigEnabled") as HTMLInputElement;
    const dateInput = document.getElementById("lightingConfigDate") as HTMLInputElement;
    const timeInput = document.getElementById("lightingConfigTime") as HTMLInputElement;
    const exaggerationInput = document.getElementById("terrainExaggeration") as HTMLInputElement;
    const [year, month, day] = dateInput.value.split("-").map(Number);
    const [hours, minutes] = timeInput.value.split(":").map(Number);
    const lightingDate = new Date(year, month - 1, day, hours, minutes, 0, 0);

    if (Number.isNaN(lightingDate.getTime())) {
      dateInput.setCustomValidity("Enter a valid date and time.");
      dateInput.reportValidity();
      return;
    }

    dateInput.setCustomValidity("");
    this.lightingEnabled = enabledInput.checked;
    this.lightingDate = lightingDate;
    this.terrainExaggeration = Number(exaggerationInput.value);
    this.applyLighting();
    this.applyTerrainExaggeration();
    Modal.getInstance("#3d-configurator-modal")?.hide();
  }

  private formatLocalDate(date: Date): string {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, "0");
    const day = date.getDate().toString().padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  private formatLocalTime(date: Date): string {
    const hours = date.getHours().toString().padStart(2, "0");
    const minutes = date.getMinutes().toString().padStart(2, "0");
    return `${hours}:${minutes}`;
  }

  private applyLighting(): void {
    if (!this.ol3d) {
      return;
    }

    const scene = this.ol3d.getCesiumScene();
    scene.globe.enableLighting = this.lightingEnabled;
    scene.atmosphere.dynamicLighting = this.lightingEnabled
      ? window.Cesium.DynamicAtmosphereLightingType.SUNLIGHT
      : window.Cesium.DynamicAtmosphereLightingType.NONE;
    scene.requestRender();
  }

  private applyTerrainExaggeration(): void {
    if (!this.ol3d) {
      return;
    }

    const scene = this.ol3d.getCesiumScene();
    scene.verticalExaggeration = this.terrainExaggeration;
    scene.requestRender();
  }

  private updateTerrainExaggerationOutput(value: string): void {
    const output = document.getElementById("terrainExaggerationValue") as HTMLOutputElement;
    output.value = value;
  }

  private moveControlsToCesiumContainer(): void {
    if (!this.ol3d) {
      return;
    }

    this.olControlsContainer ??= this.element?.parentElement as HTMLElement;
    const cesiumContainer = this.ol3d.getCesiumScene().canvas.parentElement;
    if (!cesiumContainer) {
      return;
    }

    const controls = new Set([
      this.olControlsContainer.querySelector<HTMLElement>(".ol-zoom"),
      this.olControlsContainer.querySelector<HTMLElement>(".ol-rotate"),
      ...this.olControlsContainer.querySelectorAll<HTMLElement>(".sidebar-button"),
      this.element,
    ].filter((control): control is HTMLElement => control !== null));

    controls.forEach((control) => {
      const parent = control.parentElement;
      if (!parent) {
        return;
      }

      this.reparentedControls.push({
        element: control,
        parent,
        nextSibling: control.nextSibling,
      });
      cesiumContainer.appendChild(control);
      control.classList.add("gifw-control--cesium");
    });
  }

  private restoreControlsToOpenLayersContainer(): void {
    this.reparentedControls.forEach(({ element, parent, nextSibling }) => {
      parent.insertBefore(element, nextSibling?.parentNode === parent ? nextSibling : null);
      element.classList.remove("gifw-control--cesium");
    });
    this.reparentedControls.length = 0;
  }
}
