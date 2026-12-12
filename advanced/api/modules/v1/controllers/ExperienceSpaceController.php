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
            'except' => ['options'],
        ];
        $behaviors['access'] = [
            'class' => AccessControl::class,
            'allowActions' => ['options'],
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
     *   @OA\Property(property="name", type="string"), @OA\Property(property="points", type="array", @OA\Items(type="object")))),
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
     * @OA\RequestBody(required=true, @OA\JsonContent(required={"name","points"},
     *   @OA\Property(property="name", type="string"), @OA\Property(property="points", type="array", @OA\Items(type="object")))),
     * @OA\Response(response=200, description="Validated and saved space"),
     * @OA\Response(response=404, description="Space unavailable"),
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

    public function actionOptions(): void
    {
        Yii::$app->response->statusCode = 204;
    }

    private function withSpaces(callable $action): array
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
