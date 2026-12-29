export interface Folder {
  id: string
  title: string
  count: number
}
export type CleanReply =
  | { code: number }
  | { error: string; rejected: boolean }
export interface Video {
  bvid: string
  title: string
  intro: string
  cover: string
  author: string
  duration: number
  folders: string[]
  previousFolders?: string[]
  status: 'active' | 'invalid' | 'trash'
  archived?: true
  updatedAt: number
  deletedAt?: number
  favTime: number
  introPending?: boolean
}
export interface VectorPair {
  title: Float32Array
  combined: Float32Array
  titleHash: string
  combinedHash: string
}
export interface Snapshot {
  uid: string
  folders: Folder[]
  videos: Video[]
  vectors: Record<string, Map<string, VectorPair>>
  tombstones: Record<string, number>
  updatedAt: number
}
export interface DavConfig {
  url: string
  username: string
  password: string
}
export interface SearchRequest {
  text: string
  mode: 'mixed' | 'semantic' | 'keyword'
  folders: string[]
  status: Video['status']
  looseness: number
  offset: number
  limit: number
  debug: boolean
}
export interface SearchHit {
  video: Video
  highlights: [number, number][]
  scores?: Record<string, number | string | null>
}
export interface SearchResult {
  hits: SearchHit[]
  total: number
  semanticUsed: boolean
  notice?: string
}
export interface PageInfo {
  uid: string
  folders: Folder[]
  debug: boolean
  count: number
  ready: number
  model: string
}
// 内容脚本消息直接返回 PageInfo / SearchResult / {ok:true}，失败均返回 {error:string}。
export type DeleteRequest = {
  type: 'deleteFavorites'
  uid: string
  groups: { folderId: string; title: string; bvids: string[] }[]
}
export type PageMessage =
  | { type: 'account' }
  | { type: 'info' }
  | { type: 'search'; uid: string; request: SearchRequest }
  | { type: 'options'; section?: 'library' }
  | DeleteRequest
