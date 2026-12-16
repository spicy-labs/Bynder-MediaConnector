import { Connector, Media } from "@chili-publish/studio-connectors";

// Supported file types and how each is delivered:
//   jpg / jpeg / png : original file (GraFx places these directly)
//   tif / tiff       : converted to PNG by Bynder DAT (keeps transparency), for every preview and for output
//   pdf              : DAT PNG for editor previews (transparent), original PDF for output (vector)
// Anything else (PSD, EPS, SVG, ...) is hidden from browsing and refused on detail/download.
const ORIGINAL_EXTENSIONS = ["jpg", "jpeg", "png"];
const DAT_EXTENSIONS = ["tif", "tiff"];
const PDF_EXTENSIONS = ["pdf"];
const SUPPORTED_EXTENSIONS = [...ORIGINAL_EXTENSIONS, ...DAT_EXTENSIONS, ...PDF_EXTENSIONS];

function getExtension(asset: any): string {
    return (asset?.extension?.[0] ?? "").toString().toLowerCase();
}

function isSupportedAsset(asset: any): boolean {
    return SUPPORTED_EXTENSIONS.includes(getExtension(asset));
}

function unsupportedAssetError(asset: any): Error {
    const ext = getExtension(asset) || "unknown";
    return new Error(`Unsupported file type "${ext}" for asset "${asset?.name ?? asset?.id}". Only JPG, PNG, TIFF and PDF assets are supported.`);
}

function datPngUrl(asset: any): string | null {
    const base = (asset?.transformBaseUrl ?? "").toString();
    if (!base) return null;
    return `${base}${base.includes("?") ? "&" : "?"}format=png`;
}

class BynderConnector implements Media.MediaConnector {
    private runtime: Connector.ConnectorRuntimeContext;

    constructor(runtime: Connector.ConnectorRuntimeContext) {
        this.runtime = runtime;
    }

    /**
     * CENTRALIZED REQUEST HELPER
     */
    private async request(endpoint: string, context: Connector.Dictionary, method: "GET" | "POST" = "GET", body?: string) {

        // 2. Execute actual API Call
        const response = await this.runtime.fetch(endpoint, {
            method,
            headers: {
                "Accept": "application/json"
            },
            body
        });

        if (!response.ok) {
            const err = await response.text;
            throw new Error(`Bynder API Error: ${response.status} - ${err}`);
        }

        return response;
    }

    
    getConfigurationOptions(): Connector.ConnectorConfigValue[] {
        return [
            { name: "collection", displayName: "Collection Name", type: "text" },
            { name: "collectionView", displayName: "View as collections", type: "boolean" }
        ];
    }

    getCapabilities(): Media.MediaConnectorCapabilities {
        return {
              query: true,
              detail: true,
              filtering: true,
              metadata: true,
        };
    }

    async query(
    options: Connector.QueryOptions,
    context: Connector.Dictionary
  ): Promise<Media.MediaPage> {
    let filter = "";
    if (options.filter[0] !== "") {
      filter = options.filter[0];
    }
    if(options.pageSize==1 && !options.collection) {
      const assetId = options.filter[0]
      const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${assetId}/`, context);
      const raw = JSON.parse(res.text);
      return {
        pageSize: options.pageSize,
        data: isSupportedAsset(raw) ? [this.toMediaDetail(raw)] : [],
        links: {
          nextPage: '',
        },
      }
    }
    let collectionFilter= "";
    if (context.collectionView) {
        context.collection = "";// Ignore collection filter when in collection view mode
    }

    if (options.collection == "/") {
        if (context.collection == null || context.collection === "") {
            collectionFilter = ""; // No filter, fetch all media
        }
        else{
            collectionFilter = context.collection.toString().replace(/\//g, "");
        }
    }
    else {
        collectionFilter = options.collection.toString().replace(/\//g, "");
        context.collection = ""; // Ensure context is updated with collection filter for downstream use
    }

    if (context["collectionView"] && collectionFilter == "") {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/collections/`, context);
        const collections = JSON.parse(res.text);
        const dataFormatted= collections.map((c: any)=> ({
            id: c.id,
            name: c.name,
            relativePath: "/",
            extention: "",
            type: 1, // type 1 for collection, 0 for asset
          }));

        return {
            pageSize: options.pageSize,
            data: dataFormatted,
            links: {
              nextPage: '',
            },
        };
    }


    let cid = "";
    if (collectionFilter !== "") {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/collections/?keyword=${collectionFilter}${filter ? `&keyword=${filter}` : ""}`, context);
        const collections = JSON.parse(res.text);

        if (Array.isArray(collections) && collections.length > 0) {
            cid = collections[0].id;
        }
    }

    const pageNumber = Number(options.pageToken) || 1;
    const resp = await this.request(
      `https://${this.runtime.options["baseURL"]}/api/v4/media/?page=${pageNumber}&limit=${options.pageSize}${cid ? `&collectionId=${cid}` : ""}${filter ? `&keyword=${filter}` : ""}`, context);
    
    const data = JSON.parse(resp.text);

    const dataFormatted= data.filter((d: any) => isSupportedAsset(d)).map((d: any)=> ({
      id: d.id,
      name: d.name,
      relativePath: '/',
      extention: d.extension[0],
      type: 0, // type 1 for collection, 0 for asset
      metaData: {width: d.width.toString(), height: d.height.toString(), name: d.name.toString(), brandId: d.brandId.toString()},
    }));

    return {
      pageSize: options.pageSize,
      data: dataFormatted,
      links: {
        // Paging follows Bynder's unfiltered page, so filtered-out assets don't end paging early.
        nextPage: data.length === options.pageSize ? String(pageNumber + 1) : '',
      },
  }
}

    async detail(id: string, context: Connector.Dictionary): Promise<Media.MediaDetail> {
        // Fetch detailed asset info including versions for dimensions
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/`, context);
        const asset = JSON.parse(res.text);
        if (!isSupportedAsset(asset)) {
            throw unsupportedAssetError(asset);
        }
        return this.toMediaDetail(asset);
    }

    private toMediaDetail(asset: any): Media.MediaDetail {
        const metadata: Connector.Dictionary = {
            width: asset.width.toString(),
            height: asset.height.toString(),
            name: asset.name,
            brandId: asset.brandId.toString()
        };
        // DYNAMIC METAPROPERTY MAPPING
        // Maps Bynder "metaproperties" to the requested "property_Name" format
        Object.keys(asset)
            .filter((key) => key.startsWith("property_"))
            .forEach((key) => {
                const value = asset[key];
                const name = key.toString().replace(/^property_/, "");
                // Add the value under the raw property name (without prefix), converted to string
                metadata[name] = value.toString();
            });
        return {
            id: asset.id,
            name: asset.name,
            relativePath: "/",
            type: 0,
            metaData: metadata,
        };
    }

        async download(
        id: string,
        previewType: Media.DownloadType,
        intent: Media.DownloadIntent,
        context: Connector.Dictionary
        ): Promise<Connector.ArrayBufferPointer> {

        // Get asset details to determine the file type and the right download URL
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/`, context);
        const asset = JSON.parse(res.text);
        if (!isSupportedAsset(asset)) {
            throw unsupportedAssetError(asset);
        }

        const url = await this.resolveDownloadUrl(id, asset, previewType, context);
        const picture = await this.runtime.fetch(url, { method: "GET" });
        return picture.arrayBuffer;
    }

    private async resolveDownloadUrl(
        id: string,
        asset: any,
        previewType: Media.DownloadType,
        context: Connector.Dictionary
    ): Promise<string> {
        const ext = getExtension(asset);

        // Listing thumbnails: Bynder's own JPEG derivative for every type (small and fast).
        if (previewType === "thumbnail") {
            return asset.thumbnails.thul;
        }

        // TIFF: never send the original (GraFx can't decode it). DAT PNG for every other type.
        if (DAT_EXTENSIONS.includes(ext)) {
            const dat = datPngUrl(asset);
            if (!dat) {
                throw new Error(`Asset "${asset.name}" is a TIFF but Bynder returned no DAT transform URL. Enable Dynamic Asset Transformation for this asset (it may need to be public).`);
            }
            return dat;
        }

        // PDF: transparent DAT PNG for editor previews, original vector PDF for output (fullres).
        if (PDF_EXTENSIONS.includes(ext)) {
            if (previewType === "mediumres" || previewType === "highres") {
                const dat = datPngUrl(asset);
                if (dat) return dat;
                // No DAT for this asset: fall back to Bynder's preview derivative (opaque, but it renders).
                return asset.thumbnails.webimage;
            }
            return this.getOriginalUrl(id, context);
        }

        // JPG / PNG: unchanged behaviour.
        if (previewType === "mediumres") {
            return asset.thumbnails.webimage;
        }
        return this.getOriginalUrl(id, context);
    }

    private async getOriginalUrl(id: string, context: Connector.Dictionary): Promise<string> {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/download`, context);
        return JSON.parse(res.text).s3_file;
    }
}

export default BynderConnector;