<?php

namespace api\modules\v1\services;

use api\modules\v1\models\Snapshot;
use api\modules\v1\models\Verse;
use Yii;
use yii\web\BadRequestHttpException;
use yii\web\ForbiddenHttpException;
use yii\web\NotFoundHttpException;

/** Current runtime pointer and immutable publication evidence share a single capture. */
final class ScenePublication
{
    /** The two legacy controllers publish only a mutable snapshot, without creating history. */
    public static function takeLegacyPhoto(mixed $verseId): array
    {
        if ((!is_int($verseId) && (!is_string($verseId) || !preg_match('/^[1-9][0-9]*$/D', $verseId)))
            || filter_var($verseId, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]) === false) {
            throw new BadRequestHttpException('verse_id must be a positive integer');
        }
        return self::takePhoto((int) $verseId, static function (Verse $verse): void {
            if (!$verse->editable) {
                throw new ForbiddenHttpException('You are not allowed to publish this scene');
            }
        }, true);
    }

    public static function takePhoto(int $id, callable $authorize, bool $legacy = false): array
    {
        $body = Yii::$app->request->bodyParams;
        $language = Yii::$app->request->get('cl', 'lua');
        if (!in_array($language, ['lua', 'js'], true)) {
            throw new BadRequestHttpException('Unsupported publication language');
        }
        $confirmation = $body['confirmResourceInfo'] ?? null;
        if ($confirmation !== null && !is_string($confirmation)) {
            throw new BadRequestHttpException('confirmResourceInfo must be a confirmation key');
        }
        // Preserve existing request fingerprints. Legacy snapshot writes have a distinct intent.
        $body['_publicationLanguage'] = $language;
        $result = ReliableWrite::run('verse', $id, 'publish', $legacy ? ['legacySnapshot' => $body] : $body,
            $authorize, static function (Verse $model) use ($legacy, $confirmation): array {
                if (!$legacy) {
                    return self::publish($model, $confirmation);
                }
                $snapshot = Snapshot::CreateById($model->id, $confirmation);
                if (!$snapshot->save()) {
                    throw new BadRequestHttpException('Snapshot validation or save failed');
                }
                return $snapshot->toArray([], Snapshot::TAKE_PHOTO_EXTRA_FIELDS) + ['snapshotId' => (int) $snapshot->id];
            });
        if ($legacy && !isset($result['writeReceipt'])) {
            return array_intersect_key($result, array_flip(Snapshot::TAKE_PHOTO_EXTRA_FIELDS));
        }
        return $result;
    }

    /** Called inside ReliableWrite's owner-row transaction. */
    public static function publish(Verse $verse, ?string $confirmResourceInfo = null): array
    {
        if (!Verse::getDb()->getTransaction()?->isActive) {
            throw new \LogicException('Publish through ReliableWrite');
        }
        $capture = PublicationPayload::capture($verse, $confirmResourceInfo);
        $canonical = PublicationArchive::encode($capture['body']);
        $snapshot = Snapshot::find()->where(['verse_id' => $verse->id])->one() ?? new Snapshot();
        $snapshot->verse_id = $verse->id;
        foreach ($capture['runtime'] as $field => $value) $snapshot->$field = $value;
        if (!$snapshot->save()) {
            throw new BadRequestHttpException('Snapshot validation or save failed');
        }
        $archive = PublicationArchive::append($verse, (int) $snapshot->id, $canonical, $capture['body']['language']);
        // Return the same captured values; never re-query mutable Verse relationships here.
        return $capture['runtime'] + [
            'id' => (int) $snapshot->id, 'snapshotId' => (int) $snapshot->id,
            'name' => $verse->name, 'description' => $verse->description ?? '', 'image' => $capture['image'],
            'publicationVersionId' => $archive['publicationVersionId'], 'contentHash' => $archive['contentHash'],
            'schemaVersion' => $archive['schemaVersion'], 'language' => $archive['language'],
        ];
    }

    public static function read(int $sceneId, callable $authorize): array
    {
        $verse = Verse::findOne($sceneId);
        if ($verse === null) {
            throw new NotFoundHttpException('Scene not found');
        }
        $authorize($verse);
        $snapshot = Snapshot::find()->where(['verse_id' => $sceneId])->orderBy(['id' => SORT_DESC])->one();
        // This describes the current pointer, not the contents of a past operation.
        return [
            'sceneId' => $sceneId,
            'published' => $snapshot !== null,
            'snapshotId' => $snapshot === null ? null : (int) $snapshot->id,
            'snapshotUuid' => $snapshot?->uuid,
            'verification' => 'current_snapshot',
        ];
    }
}
