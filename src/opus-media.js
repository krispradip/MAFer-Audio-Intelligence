/**
 * Genesys exports audio recordings as .opus. Amazon Transcribe batch accepts
 * Ogg-container Opus, via MediaFormat='ogg'; it does not offer MediaFormat='opus'.
 * The verified Ogg/Opus bytes can be copied to a temporary .ogg S3 object
 * without decoding/re-encoding the audio or altering the Genesys source.
 */
export function isOpusFile(key){
  return /\.opus$/i.test(String(key||''));
}
export function isOggOpusHeader(bytes){
  const buf=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes||[]);
  return buf.length>=36&&buf.subarray(0,4).toString('ascii')==='OggS'&&
    buf.subarray(4,255).includes(Buffer.from('OpusHead','ascii'));
}
export function opusInputError(){
  return Object.assign(new Error(
    'Genesys .opus file is not Ogg-container Opus. Cannot pass raw/encrypted Opus to Amazon Transcribe batch; the approved converter/decryption path is required.'
  ),{code:'OPUS_CONTAINER_UNSUPPORTED',stage:'opus-media-validation'});
}
export function encodedCopySource(bucket,key){
  return encodeURIComponent(bucket)+'/'+String(key).split('/').map(encodeURIComponent).join('/');
}
