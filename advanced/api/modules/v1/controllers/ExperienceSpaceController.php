<?php

namespace api\modules\v1\controllers;

use api\modules\v1\services\ExperienceSpaces;
use bizley\jwt\JwtHttpBearerAuth;
use common\components\security\CorsOriginPolicy;
use mdm\admin\components\AccessControl;
use OpenApi\Annotations as OA;
use Yii;
use yii\filters\auth\CompositeAuth;
use yii\filters\Cors;
use yii\rest\Controller;
use yii\web\Response;
use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaceController extends Controller
{
    public function behaviors()
    {
        $behaviors = parent::behaviors();
        $behaviors['corsFilter'] = [
            'class' => Cors::class,
            'cors' => CorsOriginPolicy::yiiConfiguration(),
        ];
        $behaviors['authenticator'] = [
            'class' => CompositeAuth::class,
            'authMethods' => [['class' => JwtHttpBearerAuth::class, 'throwException' => false]],
            // The player presents a read-only credential specific to a single published space.
            'except' => ['options', 'runtime'],
        ];
        $behaviors['access'] = [
            'class' => AccessControl::class,
            'allowActions' => ['options', 'runtime'],
        ];
        return $behaviors;
    }

    protected function verbs()
    {
        return [
            'index' => ['GET'],
            'view' => ['GET'],
            'create' => ['POST'],
            'update' => ['PUT'],
            'published-scenes' => ['GET'],
            'manifest' => ['GET'],
            'publish' => ['POST'],
            'versions' => ['GET'],
            'rollback' => ['POST'],
            'unpublish' => ['POST'],
            'credential' => ['POST'],
            'revoke-credential' => ['DELETE'],
            'delete' => ['DELETE'],
            'runtime' => ['GET'],
            'options' => ['OPTIONS'],
        ];
    }

    /** @OA\Get(path="/v1/experience-spaces", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="page", in="query", @OA\Schema(type="integer", minimum=1)),
     * @OA\Parameter(name="per-page", in="query", @OA\Schema(type="integer", minimum=1, maximum=100)),
     * @OA\Response(response=200, description="Page of the signed-in user's spaces")) */
    public function actionIndex(int $page = 1): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->listing($this->page($page), $this->pageSize()));
    }

    /** @OA\Get(path="/v1/experience-spaces/{id}", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=200, description="Owned space with points"),
     * @OA\Response(response=404, description="Space unavailable")) */
    public function actionView(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->view($id));
    }

    /** @OA\Post(path="/v1/experience-spaces", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\RequestBody(required=true, @OA\JsonContent(required={"name","points"},
     *   @OA\Property(property="name", type="string"), @OA\Property(property="points", type="array", @OA\Items(type="object")),
     *   @OA\Property(property="slamMaps", type="array", @OA\Items(type="object")))),
     * @OA\Response(response=201, description="Validated and saved space"),
     * @OA\Response(response=422, description="Invalid configuration or scene reference")) */
    public function actionCreate(): array
    {
        $space = $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->save(null, Yii::$app->request->bodyParams));
        Yii::$app->response->statusCode = 201;
        return $space;
    }

    /** @OA\Put(path="/v1/experience-spaces/{id}", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\RequestBody(required=true, @OA\JsonContent(required={"name","points","revision"},
     *   @OA\Property(property="name", type="string"), @OA\Property(property="points", type="array", @OA\Items(type="object")),
     *   @OA\Property(property="revision", type="integer"), @OA\Property(property="slamMaps", type="array", @OA\Items(type="object")))),
     * @OA\Response(response=200, description="Validated and saved space"),
     * @OA\Response(response=404, description="Space unavailable"),
     * @OA\Response(response=409, description="The draft revision has changed"),
     * @OA\Response(response=422, description="Invalid configuration or scene reference")) */
    public function actionUpdate(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->save($id, Yii::$app->request->bodyParams));
    }

    /** @OA\Get(path="/v1/experience-spaces/published-scenes", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="search", in="query", @OA\Schema(type="string", maxLength=120)),
     * @OA\Parameter(name="page", in="query", @OA\Schema(type="integer", minimum=1)),
     * @OA\Parameter(name="per-page", in="query", @OA\Schema(type="integer", minimum=1, maximum=100)),
     * @OA\Response(response=200, description="Page of viewable scenes that have published snapshots")) */
    public function actionPublishedScenes(int $page = 1, string $search = ''): array
    {
        if (!mb_check_encoding($search, 'UTF-8') || mb_strlen($search, 'UTF-8') > 120) {
            throw new UnprocessableEntityHttpException('场景搜索最多包含 120 个字符。');
        }
        return $this->withSpaces(
            fn (ExperienceSpaces $spaces) => $spaces->publishedScenes($this->page($page), $this->pageSize(), trim($search))
        );
    }

    /** @OA\Get(path="/v1/experience-spaces/{id}/manifest", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=200, description="Versioned Unity initialization JSON"),
     * @OA\Response(response=404, description="Space unavailable"),
     * @OA\Response(response=422, description="A scene is no longer published or accessible")) */
    public function actionManifest(int $id): array
    {
        $manifest = $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->manifest($id));
        $response = Yii::$app->response;
        $response->format = Response::FORMAT_JSON;
        $response->headers->set('Content-Disposition', 'attachment; filename="space-' . $id . '.json"');
        return $manifest;
    }

    /** @OA\Post(path="/v1/experience-spaces/{id}/publish", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\RequestBody(required=true, @OA\JsonContent(required={"revision"}, @OA\Property(property="revision", type="integer"))),
     * @OA\Response(response=200, description="Published the validated draft and returned its details"),
     * @OA\Response(response=409, description="The draft revision has changed"),
     * @OA\Response(response=422, description="Invalid published scene reference or SLAM calibration")) */
    public function actionPublish(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->publish($id, Yii::$app->request->post('revision')));
    }

    /** @OA\Get(path="/v1/experience-spaces/{id}/versions", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Parameter(name="page", in="query", @OA\Schema(type="integer", minimum=1)),
     * @OA\Parameter(name="per-page", in="query", @OA\Schema(type="integer", minimum=1, maximum=100)),
     * @OA\Response(response=200, description="Page of previous space releases in reverse chronological order")) */
    public function actionVersions(int $id, int $page = 1): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->versions($id, $this->page($page), $this->pageSize()));
    }

    /** @OA\Post(path="/v1/experience-spaces/{id}/rollback", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\RequestBody(required=true, @OA\JsonContent(required={"version"}, @OA\Property(property="version", type="integer"))),
     * @OA\Response(response=200, description="Reissued a prior release after checking assets and access")) */
    public function actionRollback(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->rollback($id, Yii::$app->request->post('version')));
    }

    /** @OA\Post(path="/v1/experience-spaces/{id}/unpublish", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=200, description="Removed the current release from the device endpoint")) */
    public function actionUnpublish(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->unpublish($id));
    }

    /** @OA\Post(path="/v1/experience-spaces/{id}/credential", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=200, description="Rotated the read-only device credential. The token is returned only once.")) */
    public function actionCredential(int $id): array
    {
        return $this->withSpaces(fn (ExperienceSpaces $spaces) => ['token' => $spaces->rotateCredential($id)]);
    }

    /** @OA\Delete(path="/v1/experience-spaces/{id}/credential", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=204, description="Revoked the device credential")) */
    public function actionRevokeCredential(int $id): void
    {
        $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->revokeCredential($id));
        Yii::$app->response->statusCode = 204;
    }

    /** @OA\Delete(path="/v1/experience-spaces/{id}", tags={"Experience Space"}, security={{"Bearer":{}}},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Response(response=204, description="Deleted an unpublished space and its releases"),
     * @OA\Response(response=409, description="Unpublish the active release first")) */
    public function actionDelete(int $id): void
    {
        $this->withSpaces(fn (ExperienceSpaces $spaces) => $spaces->delete($id));
        Yii::$app->response->statusCode = 204;
    }

    /** @OA\Get(path="/v1/experience-spaces/{id}/runtime", tags={"Experience Space"},
     * @OA\Parameter(name="id", in="path", required=true, @OA\Schema(type="integer")),
     * @OA\Parameter(name="X-Space-Token", in="header", required=true, @OA\Schema(type="string")),
     * @OA\Response(response=200, description="Published Unity configuration"),
     * @OA\Response(response=401, description="Invalid or revoked credential"),
     * @OA\Response(response=410, description="Space is offline"),
     * @OA\Response(response=422, description="Scene or calibration no longer available")) */
    public function actionRuntime(int $id): array
    {
        Yii::$app->response->headers->set('Cache-Control', 'private, no-store');
        Yii::$app->response->format = Response::FORMAT_JSON;
        $token = (string) Yii::$app->request->headers->get('X-Space-Token');
        return Yii::$app->db->useMaster(fn () => ExperienceSpaces::runtime($id, $token));
    }

    public function actionOptions(): void
    {
        Yii::$app->response->statusCode = 204;
    }

    private function withSpaces(callable $action): mixed
    {
        Yii::$app->response->headers->set('Cache-Control', 'private, no-store');
        // Read newly saved drafts immediately and always check current scene access.
        return Yii::$app->db->useMaster(fn () => $action(new ExperienceSpaces((int) Yii::$app->user->id)));
    }

    private function page(int $page): int
    {
        return max(1, min(1000000, $page));
    }

    private function pageSize(): int
    {
        $size = filter_var(Yii::$app->request->get('per-page', 20), FILTER_VALIDATE_INT);
        return $size === false ? 20 : max(1, min(100, $size));
    }
}
