namespace GIFrameworkMaps.Web
{
	public class ThreeDOptions
	{
		public const string ThreeD = "3D";
		public string CesiumIonApiKey { get; set; }
		public TerrainOptions Terrain { get; set; } = new();
		public BuildingsOptions Buildings { get; set; } = new();

		public class TerrainOptions
		{
			public int CesiumIonAssetId { get; set; } = 1;
			public string CustomTerrainProviderTileJsonURL { get; set; }
		}

		public class BuildingsOptions
		{
			public bool Enabled { get; set; } = true;
			// 96188 is the Cesium OSM Buildings asset
			public int CesiumIonAssetId { get; set; } = 96188;
			public string CustomBuildingProviderTileJsonURL { get; set; }
		}
	}
}
